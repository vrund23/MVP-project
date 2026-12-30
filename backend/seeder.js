'use strict';

const mongoose = require('mongoose');
const logger = require('./logger');
const { connectDatabase } = require('./config/database');

const bundled = require('./data/catalog.json');
// A fixed 12-byte ObjectId for the first bundled product makes simultaneous
// empty-catalog seeds contend on the same insert, even under snapshot isolation.
const seedId = new mongoose.Types.ObjectId(bundled[0]?._id ?? Buffer.from('catalog-seed'));

async function seedCatalog(catalog = bundled) {
  const Product = require('./models/Product');
  await Product.init();
  try {
    return await Product.db.transaction(async session => {
      // Even a completely hidden catalog still owns its stock and order references.
      if (await Product.exists({}).session(session)) return 0;
      if (!Array.isArray(catalog) || !catalog.length) throw new Error('Expected a nonempty catalog.');
      const [first, ...rest] = catalog;
      const initial = catalog === bundled ? { ...first, _id: seedId } : first;
      await new Product(initial).save({ session });
      if (rest.length) await Product.insertMany(rest, { session, ordered: true });
      return catalog.length;
    });
  } catch (error) {
    // Only the confirmed winning seed's first insert counts as a harmless retry.
    if (catalog === bundled && error.code === 11000 && error.keyPattern?._id === 1 &&
        seedId.equals(error.keyValue?._id) && await Product.exists({ _id: seedId })) return 0;
    throw error;
  }
}

async function main() {
  const { databaseUri, loadEnvironment } = require('./config/environment');
  loadEnvironment();
  if (process.env.RENDER === 'true' || process.env.NODE_ENV === 'production' || process.env.STORE_ENV) {
    logger.error('Hosted catalog seeding disabled');
    process.exitCode = 1;
    return;
  }
  // Do not let an accidentally copied Atlas URI seed a hosted catalog.
  const uri = databaseUri();
  const { hosts, directConnection } = new mongoose.mongo.MongoClient(uri).options;
  if (!directConnection || hosts.length !== 1 || !['127.0.0.1', '::1', 'localhost'].includes(hosts[0].host)) {
    logger.error('Catalog seeding requires a direct local connection');
    process.exitCode = 1;
    return;
  }
  try {
    await connectDatabase(uri);
    const count = await seedCatalog();
    logger.info(count ? 'Seeded catalog' : 'Skipped seeding because products already exist', { count });
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch(error => {
    logger.error('Catalog seeding failed', { code: logger.diagnosticCode(error) });
    process.exitCode = 1;
  });
}

module.exports = { seedCatalog };
