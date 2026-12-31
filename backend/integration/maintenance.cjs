'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const fs = require('node:fs/promises');
const mongoose = require('mongoose');
const { testDatabase } = require('../test-support/database');
const { run, target } = require('../maintenance/cli');
const { backup, backupKey, readBackup } = require('../maintenance/backup');
const { migrate } = require('../maintenance/migrations');

const version = '001-user-auth-version';

test('maintenance stops before connecting on mismatched targets, keys and arguments', async () => {
  const env = { STORE_ENV: 'local', EXPECTED_DB_NAME: 'demo_local',
    MONGODB_URI: 'mongodb://127.0.0.1/demo_local?directConnection=true' };
  assert.equal(target(env), env.MONGODB_URI);
  assert.throws(() => target({ ...env, MONGODB_URI: env.MONGODB_URI.replace('127.0.0.1', 'example.test') }), /LOOPBACK/);
  assert.throws(() => target({ ...env, EXPECTED_DB_NAME: 'other' }), /MISMATCH/);
  assert.throws(() => target({ ...env, STORE_ENV: 'production' }), /REQUIRE_SECURE_ATLAS/);
  assert.throws(() => backupKey({}), /INVALID_BACKUP_KEY/);
  const key = randomBytes(32).toString('hex');
  assert.throws(() => backupKey({ BACKUP_ENCRYPTION_KEY: key, JWT_SECRET: key }), /INVALID_BACKUP_KEY/);
  await assert.rejects(run(['migrate', 'apply', version, 'wrong'], env), /INVALID_ARGUMENTS/);
  await assert.rejects(run(['migrate', 'reset'], env), /INVALID_ARGUMENTS/);
});

test('encrypted snapshots restore BSON, indexes and business data without reviving sessions', async t => {
  const uri = await testDatabase(t);
  const db = mongoose.connection.db;
  const client = db.client;
  const dir = await fs.mkdtemp(join(tmpdir(), 'mcc-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = { STORE_ENV: 'local', EXPECTED_DB_NAME: db.databaseName, RESTORE_MONGODB_URI: uri,
    BACKUP_ENCRYPTION_KEY: randomBytes(32).toString('hex') };
  const key = backupKey(env);
  await assert.rejects(backup(db, 'local', dir, key), /MISSING_STORE_COLLECTIONS/);
  await Promise.all(['User', 'Product', 'Order', 'Session'].map(model => require('../models/' + model).init()));
  const user = { _id: new mongoose.Types.ObjectId(), email: 'synthetic@example.test', role: 'owner',
    mfaSecret: 'encrypted-fixture', challenge: { pending: 'temporary' } };
  await db.collection('users').insertOne(user);
  await db.collection('jobs').insertOne({ state: 'queued' });
  await db.collection('sessions').insertOne({ refreshHash: 'temporary' });
  await db.collection('products').insertOne({ variants: [{ stock: 3, price: 499.75 }], isAvailable: false });
  const order = { customer: user._id, createdAt: new Date(), customizations: { giftNote: 'private fixture' },
    payment: { refundedPaise: 500 }, orderStatus: 'cancelled' };
  await db.collection('orders').insertOne(order);
  await migrate(db, 'apply', version);
  const result = await backup(db, 'local', dir, key);
  assert.deepEqual(result.counts, { products: 1, orders: 1, users: 1, schema_migrations: 1 });
  const file = join(dir, result.file);
  const bytes = await fs.readFile(file);
  assert.equal(bytes.includes('private fixture'), false);
  assert.deepEqual((await run(['verify', file], env)).counts, result.counts);
  await assert.rejects(readBackup(file, randomBytes(32), 'local', db.databaseName));
  await assert.rejects(readBackup(file, key, 'staging', db.databaseName), /MISMATCH/);
  await assert.rejects(readBackup(file, key, 'local', 'different'), /MISMATCH/);
  await assert.rejects(run(['restore', file], { ...env, RESTORE_MONGODB_URI: 'mongodb://example.test/' }), /LOOPBACK/);
  const { target: name } = await run(['restore', file], env);
  assert.match(name, /^mcc_restore_[a-f0-9]{32}$/);
  const restored = client.db(name);
  try {
    assert.deepEqual(await restored.collection('orders').findOne({}), order);
    assert.equal((await restored.collection('products').findOne({})).isAvailable, false);
    assert.equal(await restored.collection('jobs').countDocuments(), 0);
    assert.equal(await restored.collection('sessions').countDocuments(), 0);
    const owner = await restored.collection('users').findOne({});
    assert.equal(owner.mfaSecret, user.mfaSecret);
    assert.equal(owner.challenge, undefined);
    assert.equal((await db.collection('users').findOne({})).challenge.pending, 'temporary');
    assert.ok((await restored.collection('users').indexes()).some(i => i.name === 'one_owner' && i.unique));
    assert.deepEqual((await migrate(restored)).applied, [version]);
  } finally {
    await restored.dropDatabase();
  }
  bytes[bytes.length - 1] ^= 1;
  await fs.writeFile(file, bytes);
  await assert.rejects(run(['restore', file], env));
});

test('dry run, duplicate apply, selective rollback and transactional conflict handling', async t => {
  await testDatabase(t);
  const db = mongoose.connection.db;
  const users = db.collection('users');
  await users.insertMany([{ name: 'legacy' }, { name: 'current', authVersion: 0 }, { name: 'changed', authVersion: 4 }]);
  const history = db.collection('schema_migrations');
  assert.deepEqual(await migrate(db), { applied: [], pending: [version], nextAffected: 1 });
  assert.equal((await users.findOne({ name: 'legacy' })).authVersion, undefined);
  assert.equal(await history.countDocuments(), 0);
  await assert.rejects(migrate(db, 'apply', 'unknown'), /OUT_OF_ORDER/);
  assert.equal((await migrate(db, 'apply', version)).affected, 1);
  assert.equal((await migrate(db, 'apply', version)).status, 'already applied');
  assert.equal(await history.countDocuments(), 1);
  assert.equal((await migrate(db, 'rollback', version)).affected, 1);
  assert.equal((await users.findOne({ name: 'legacy' })).authVersion, undefined);
  assert.equal((await users.findOne({ name: 'current' })).authVersion, 0);
  assert.equal((await users.findOne({ name: 'changed' })).authVersion, 4);
  await migrate(db, 'apply', version);
  await users.updateOne({ name: 'legacy' }, { $inc: { authVersion: 1 } });
  await assert.rejects(migrate(db, 'rollback', version), /CONFLICT/);
  assert.equal(await history.countDocuments(), 3);
  assert.equal((await users.findOne({ name: 'legacy' })).authVersion, 1);
  await history.updateOne({ _id: 1 }, { $set: { checksum: 'unexpected' } });
  await assert.rejects(migrate(db), /HISTORY_MISMATCH/);
});

test('the CLI plans without writes and requires a verified backup before applying', async t => {
  const uri = await testDatabase(t);
  const db = mongoose.connection.db;
  await Promise.all(['orders', 'products', 'users'].map(name => db.createCollection(name)));
  await db.collection('users').insertOne({ name: 'legacy' });
  const dir = await fs.mkdtemp(join(tmpdir(), 'mcc-cli-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = { STORE_ENV: 'local', MONGODB_URI: uri, EXPECTED_DB_NAME: db.databaseName, BACKUP_DIR: dir };
  const { spawnSync } = require('node:child_process');
  const command = args => {
    const child = spawnSync(process.execPath, [require.resolve('../maintenance/cli'), ...args],
      { env, encoding: 'utf8', timeout: 15000 });
    assert.ifError(child.error);
    assert.ok(!(child.stdout + child.stderr).includes(uri));
    return child;
  };
  const operation = ['migrate', 'apply', version, db.databaseName];
  assert.equal(JSON.parse(command(['migrate']).stdout).nextAffected, 1);
  assert.match(command(operation).stderr, /INVALID_BACKUP_KEY/);
  assert.equal(await db.collection('schema_migrations').countDocuments(), 0);
  assert.deepEqual(await fs.readdir(dir), []);
  env.BACKUP_ENCRYPTION_KEY = randomBytes(32).toString('hex');
  const applied = command(operation);
  assert.equal(applied.status, 0, applied.stderr);
  const { snapshot, migration } = JSON.parse(applied.stdout);
  assert.equal(migration.affected, 1);
  const before = await readBackup(join(dir, snapshot.file), backupKey(env), 'local', db.databaseName);
  assert.ok(!before.tables.some(c => c.name === 'schema_migrations'));
  assert.equal((await db.collection('users').findOne({})).authVersion, 0);
});
