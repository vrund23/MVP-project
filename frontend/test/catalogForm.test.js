import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formFor, makeEmptyVariant, productPayload } from '../src/catalogForm.js';

const saved = {
  _id: 'product', updatedAt: '2030-03-01T00:00:00.000Z', isAvailable: false,
  category: 'cakes', title: 'Bento Cake', cakeLevels: 2, dietaryTags: ['nut-free'],
  variants: [
    { _id: 'first', variantId: 'mini', price: 125.25, stock: 7, imageUrl: 'https://example.test/a.webp' },
    { _id: 'second', variantId: 'large', price: 250, stock: 1, imageUrl: 'https://example.test/b.webp' },
  ],
};

test('title edits leave visibility, inventory and unrelated owner fields alone', () => {
  const form = formFor(saved);
  assert.deepEqual(productPayload(form, saved), {});
  form.title = 'Chocolate Bento';
  assert.deepEqual(productPayload(form, saved), {
    title: 'Chocolate Bento', expectedUpdatedAt: saved.updatedAt,
  });
  assert.equal(saved.title, 'Bento Cake');
});

test('variant edits preserve IDs, send explicit zero stock and omit unchanged stock', () => {
  const form = formFor(saved);
  form.variants.reverse();
  form.variants[0].stock = '0';
  form.variants[1].price = '140.25';
  form.variants.push({ ...makeEmptyVariant(), price: '100', stock: '2' });
  const { variants } = productPayload(form, saved);
  assert.equal(variants[0].variantId, 'large');
  assert.equal(variants[0].stock, 0);
  assert.equal(variants[1].variantId, 'mini');
  assert.equal(variants[1].price, 140.25);
  assert.ok(!('stock' in variants[1]));
  assert.equal(variants[2].stock, 2);
  assert.ok(variants.every(v => !('_id' in v)));
  assert.deepEqual(saved.variants.map(v => v.stock), [7, 1]);
});

test('category changes clear previous numeric options and preserve zeroes', () => {
  const form = formFor(saved);
  form.category = 'chocolates';
  form.cocoaPercentage = '0';
  assert.deepEqual(productPayload(form, saved), {
    category: 'chocolates', cakeLevels: null, cocoaPercentage: 0, expectedUpdatedAt: saved.updatedAt,
  });
  const create = productPayload(form);
  assert.equal(create.cocoaPercentage, 0);
  assert.ok(!('cakeLevels' in create));
  assert.equal(create.variants[0].stock, 7);
});
