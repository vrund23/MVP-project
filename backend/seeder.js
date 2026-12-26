'use strict';

const mongoose = require('mongoose');
const Product = require('./models/Product');

const bundled = require('./data/catalog.json');
// A fixed 12-byte ObjectId for the first bundled product makes simultaneous
// empty-catalog seeds contend on the same insert, even under snapshot isolation.
const seedId = new mongoose.Types.ObjectId(bundled[0]?._id ?? Buffer.from('catalog-seed'));

async function seedCatalog(catalog = bundled) {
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
  require('dotenv').config({ path: require('node:path').join(__dirname, '.env') });
  if (!process.env.MONGODB_URI) {
    console.error('Set MONGODB_URI before seeding the catalog.');
    process.exitCode = 1;
    return;
  }

  try {
    require('node:dns').setServers(['8.8.8.8', '8.8.4.4']);
    await mongoose.connect(process.env.MONGODB_URI);
    const count = await seedCatalog();
    console.log(count ? `Seeded ${count} products.` : 'Skipped seeding because products already exist.');
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error('Catalog seeding failed.', error.name, error.code);
    process.exitCode = 1;
  });
}

module.exports = { seedCatalog };