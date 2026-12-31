// Only use an isolated database on the disposable loopback replica set.
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { testDatabase } = require('../test-support/database');
const { test } = require('node:test');
const mongoose = require('mongoose');
const { connectDatabase, databaseReady } = require('../config/database');

test('primary reads, index upgrades and order history on a local replica set', async t => {
  await assert.rejects(connectDatabase(' '), { code: 'MISSING_MONGODB_URI' });
  assert.equal(await databaseReady(), false);
  await testDatabase(t, { secondaryPreferred: true });
  assert.equal(await databaseReady(), true);
  const db = mongoose.connection.db;
  assert.equal(db.readPreference.mode, 'primary');

  // Simulate an upgrade. Model initialization should keep the old indexes intact.
  const legacyBuyer = await db.collection('orders').createIndex({ customer: 1, createdAt: -1 });
  const legacyCategory = await db.collection('products').createIndex({ category: 1, isAvailable: 1 });
  const User = require('../models/User');
  const Order = require('../models/Order');
  const Product = require('../models/Product');
  await Promise.all([User.init(), Order.init(), Product.init()]);
  assert.ok((await User.listIndexes()).some(i => i.name === 'one_owner' && i.unique));
  const newest = { createdAt: -1, _id: -1 };
  for (const [model, legacy, filtered] of [
    [Order, legacyBuyer, { customer: 1, ...newest }],
    [Product, legacyCategory, { category: 1, isAvailable: 1, ...newest }],
  ]) {
    const indexes = await model.listIndexes();
    assert.ok(indexes.some(i => i.name === legacy));
    for (const key of [newest, filtered]) {
      assert.ok(indexes.some(i => JSON.stringify(i.key) === JSON.stringify(key)));
    }
  }

  // A history page can stop after its limit, even with identical timestamps.
  const customer = new mongoose.Types.ObjectId();
  const createdAt = new Date();
  await Order.collection.insertMany(Array.from({ length: 300 }, () => ({ customer, createdAt })));
  const plan = await Order.find({ customer }).sort(newest).limit(20).explain('executionStats');
  assert.equal(plan.executionStats.nReturned, 20);
  assert.equal(plan.executionStats.totalDocsExamined, 20);
  assert.equal(plan.executionStats.totalKeysExamined, 20);

  const hello = t.mock.method(db, 'command', async () => ({
    isWritablePrimary: true, logicalSessionTimeoutMinutes: 30,
  }));
  assert.equal(await databaseReady(), false, 'standalone MongoDB cannot run transactions');
  hello.mock.mockImplementation(async () => ({
    isWritablePrimary: true, logicalSessionTimeoutMinutes: 30, msg: 'isdbgrid',
  }));
  assert.equal(await databaseReady(), true, 'mongos supports transactions');
  hello.mock.restore();
});

test('a stalled readiness command is cancelled before the five-second HTTP deadline', async t => {
  await testDatabase(t);
  const stalled = t.mock.method(mongoose.connection.db, 'command', async (command, { signal }) => {
    assert.equal(command.hello, 1);
    await delay(5000, undefined, { signal });
  });
  await assert.rejects(databaseReady(), { name: 'AbortError' });
  stalled.mock.restore();
  assert.equal(await databaseReady(), true);
});

test('a burst queues behind the bounded pool and releases every checkout', async t => {
  await testDatabase(t);
  const { databaseStatus } = require('../config/database');
  const client = mongoose.connection.getClient();
  const { pool, ready } = await databaseStatus();
  assert.equal(ready, true);
  assert.deepEqual(pool, { minPoolSize: 2, maxPoolSize: 10, waitQueueTimeoutMS: 5000 });
  assert.equal(client.options.writeConcern.w, 'majority');
  assert.equal(client.options.retryWrites, true);
  assert.equal(client.options.retryReads, true);
  let active = 0, peak = 0, failed = 0;
  const events = {
    connectionCheckedOut() { peak = Math.max(peak, ++active); },
    connectionCheckedIn() { --active; },
    connectionCheckOutFailed() { ++failed; },
  };
  for (const [event, listener] of Object.entries(events)) client.on(event, listener);
  try {
    const reads = await Promise.all(Array.from({ length: 50 }, () => mongoose.connection.db.command({ ping: 1 })));
    assert.ok(reads.every(row => row.ok === 1));
    assert.ok(peak > 0 && peak <= pool.maxPoolSize);
    assert.equal(active, 0);
    assert.equal(failed, 0);
    t.diagnostic('50 concurrent pings, peak checked-out connections ' + peak);
  } finally {
    for (const [event, listener] of Object.entries(events)) client.off(event, listener);
  }
});
