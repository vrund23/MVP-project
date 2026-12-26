'use strict';

const Product = require('../models/Product');
const Order = require('../models/Order');
const ServiceError = require('./ServiceError');

const options = { returnDocument: 'after', runValidators: true };

async function replaceVariants(current, variants, session) {
  const existing = new Map(current.variants.map(v => [v.variantId, v]));
  const next = variants.map(variant => {
    const id = variant.variantId.trim();
    const previous = existing.get(id);
    if (!previous) return variant;
    existing.delete(id);
    // Match by the persistent variant ID, even when the display order changes.
    return { ...variant, _id: previous._id, stock: variant.stock ?? previous.stock };
  });

  // A cancellation must still be able to put each item back on its original variant.
  if (existing.size) {
    const reserved = await Order.exists({
      orderStatus: { $in: ['placed', 'confirmed'] },
      items: { $elemMatch: { product: current._id, variantId: { $in: [...existing.keys()] } } },
    }).session(session);
    if (reserved) {
      throw new ServiceError(409, 'An open order uses a removed variant. Keep the variant or hide the product.');
    }
  }
  return next;
}

exports.updateProduct = async (id, input, expectedUpdatedAt) => {
  if (expectedUpdatedAt !== undefined && (typeof expectedUpdatedAt !== 'string' ||
      !Number.isFinite(Date.parse(expectedUpdatedAt)) ||
      new Date(expectedUpdatedAt).toISOString() !== expectedUpdatedAt)) {
    throw new ServiceError(400, 'Invalid product update timestamp.');
  }

  // A visibility-only update never rewrites price or stock.
  if (!input.variants && expectedUpdatedAt === undefined) {
    return Product.findByIdAndUpdate(id, input, options);
  }

  // Checkout and cancellation write this same product. A concurrent write
  // causes MongoDB to retry the entire check against the latest inventory.
  return Product.db.transaction(async session => {
    const current = await Product.findById(id).select('variants updatedAt').session(session).lean();
    if (!current) return null;
    if (expectedUpdatedAt !== undefined && current.updatedAt?.toISOString() !== expectedUpdatedAt) {
      throw new ServiceError(409, 'This product changed. Reload the catalog before editing it again.');
    }
    const changes = { ...input };
    if (input.variants) changes.variants = await replaceVariants(current, input.variants, session);
    return Product.findByIdAndUpdate(id, changes, { ...options, session });
  });
};