// Only use a randomly named database on a disposable local replica set.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomBytes } = require('node:crypto');
const mongoose = require('mongoose');
const { seedCatalog } = require('../seeder');
const Product = require('../models/Product');
const catalog = require('../data/catalog.json');

test('catalog seeding is atomic and preserves existing products, including hidden items', async t => {
  const port = Number(process.env.AUTH_TEST_PORT);
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536, 'Set AUTH_TEST_PORT');
  const dbName = 'seed_test_' + randomBytes(12).toString('hex');
  await mongoose.connect('mongodb://127.0.0.1:' + port + '/' + dbName, {
    directConnection: true, serverSelectionTimeoutMS: 3000,
  });
  t.after(async () => {
    try {
      if (mongoose.connection.name === dbName) await mongoose.connection.dropDatabase();
    } finally { await mongoose.disconnect(); }
  });

  // Fail the second write in MongoDB, after validation and the first insert.
  const duplicate = { ...catalog[0], _id: new mongoose.Types.ObjectId() };
  await assert.rejects(seedCatalog([duplicate, duplicate]), { code: 11000 });
  assert.equal(await Product.countDocuments(), 0);

  const attempts = await Promise.all([seedCatalog(), seedCatalog()]);
  assert.deepEqual(attempts.sort((a, b) => a - b), [0, catalog.length]);
  assert.equal(await Product.countDocuments(), catalog.length);
  assert.equal(await seedCatalog(), 0);

  await Product.updateMany({}, { $set: { isAvailable: false, 'variants.0.stock': 7 } });
  const read = () => Product.find({}).sort({ _id: 1 }).lean();
  const before = await read();
  assert.ok(before.every(row => !row.isAvailable && row.variants[0].stock === 7));
  assert.equal(await seedCatalog(), 0);
  assert.deepEqual(await read(), before);
});