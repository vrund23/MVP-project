// Only use an isolated database on the disposable loopback replica set.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomBytes } = require('node:crypto');
const mongoose = require('mongoose');
const { connectDatabase, databaseReady } = require('../config/database');

test('primary reads, index upgrades and order history on a local replica set', async t => {
  const port = Number(process.env.AUTH_TEST_PORT);
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536, 'Set AUTH_TEST_PORT');
  const dbName = 'database_test_' + randomBytes(12).toString('hex');
  const uri = 'mongodb://127.0.0.1:' + port + '/' + dbName;
  t.after(async () => {
    try {
      if (mongoose.connection.name === dbName) await mongoose.connection.dropDatabase();
    } finally { await mongoose.disconnect(); }
  });

await assert.rejects(connectDatabase(' '), { code: 'MISSING_MONGODB_URI' });
  assert.equal(await databaseReady(), false);
  await connectDatabase(uri + '?directConnection=true&readPreference=secondaryPreferred');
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