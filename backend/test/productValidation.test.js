const { test, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const Product = require('../models/Product');
const { mockAccounts } = require('../test-support/accounts');
const { toPaise } = require('../money');

const product = require('../data/catalog.json')[0];
const variant = product.variants[0];
const previousSecret = process.env.JWT_SECRET;
let server, url, owner;

before(async () => {
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  ({ owner } = mockAccounts(mock));
  server = require('../app').listen(0, '127.0.0.1');
  await once(server, 'listening');
  url = 'http://127.0.0.1:' + server.address().port + '/api/products';
});

after(() => {
  server?.close();
  mock.restoreAll();
  if (previousSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousSecret;
});

async function write(body, method = 'PUT') {
  const response = await fetch(method === 'POST' ? url : url + '/0123456789abcdef01234567', {
    method, headers: { Authorization: 'Bearer ' + owner, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  await response.json();
  return response.status;
}

test('INR prices must have a safe, exact representation in paise', () => {
  for (const [price, paise] of [[0, 0], [0.01, 1], [1.15, 115], [400, 40000]]) {
    assert.equal(toPaise(price), paise);
  }
  for (const price of [undefined, null, false, '1', -1, 0.001, 12.345, Infinity, NaN, Number.MAX_SAFE_INTEGER]) {
    assert.equal(toPaise(price), null);
  }
});

test('catalog filters reject invalid values and treat search punctuation literally', async t => {
  const find = t.mock.method(Product, 'find', () => ({
    select() { return this; }, sort() { return this; }, lean: async () => [],
  }));
  for (const query of ['category=other', 'category=cakes&category=hampers', 'search=one&search=two',
    'badge=one&badge=two', 'subcategory=%20', 'search=%00']) {
    const response = await fetch(url + '?' + query);
    assert.equal(response.status, 400, query);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    await response.json();
  }
  assert.equal(find.mock.callCount(), 0);
  const search = 'Cake + Gift [A] (50%) *';
  const response = await fetch(url + '?' + new URLSearchParams({ category: ' Cakes ', search }));
  assert.equal(response.status, 200);
  await response.json();
  const [filter] = find.mock.calls[0].arguments;
  assert.equal(filter.category, 'cakes');
  assert.equal(filter.isAvailable, true);
  const regex = new RegExp(filter.title.$regex, filter.title.$options);
  assert.match(search.toLowerCase(), regex);
  assert.doesNotMatch('Cakeee Gift A 50%', regex);
});

test('invalid fields, conflicting variants and unsafe image URLs never reach product writes', async t => {
  const create = t.mock.method(Product, 'create', async input => input);
  const update = t.mock.method(Product, 'findByIdAndUpdate', async (id, input) => input);
  const changes = [
    { variantId: '  ' }, { weight: '' }, { price: -1 }, { price: 1.001 }, { stock: -1 },
    { stock: Number.MAX_SAFE_INTEGER + 1 },
    ...['relative.png', 'ftp://example.test/a', 'https://', 'https:///image', 'https://user:pass@example.test/a',
      'data:image/png;base64,dGVzdA=='].map(imageUrl => ({ imageUrl })),
  ];
  for (const data of [
    { title: '   ' }, { shelfLife: '  ' }, { leadTimeHours: -1 }, { leadTimeHours: 1e30 },
    { itemsIncluded: [''] }, { dietaryTags: ['unknown'] }, { cakeLevels: 1.5 }, { cocoaPercentage: 101 }, { category: 'other' },
    { variants: [variant, { ...variant, variantId: ' ' + variant.variantId + ' ' }] },
    ...changes.map(change => ({ variants: [{ ...variant, ...change }] })),
  ]) {
    assert.equal(await write(data), 400, JSON.stringify(data));
    assert.equal(await write({ ...product, ...data }, 'POST'), 400);
  }
  assert.equal(await write({ title: 'Missing other required fields' }, 'POST'), 400);
  assert.equal(create.mock.callCount(), 0);
  assert.equal(update.mock.callCount(), 0);
});

test('partial updates preserve valid zero values, prices in paise and absolute image URLs', async t => {
  const update = t.mock.method(Product, 'findByIdAndUpdate', async (id, input) => input);
  const session = {};
  t.mock.method(Product.db, 'transaction', async work => work(session));
  t.mock.method(Product, 'findById', () => ({
    select() { return this; },
    session(value) { assert.equal(value, session); return this; },
    lean: async () => ({ variants: [] }),
  }));
  const edits = [
    { isAvailable: false, leadTimeHours: 0 }, { leadTimeHours: 0.5 },
    { variants: [{ ...variant, price: 1.15, stock: 0, imageUrl: 'https://cdn.example.test/a.webp?width=800' }] },
  ];
  for (const edit of edits) {
    assert.equal(await write(edit), 200);
    assert.deepEqual(update.mock.calls.at(-1).arguments[1], edit);
    if (edit.variants) assert.equal(update.mock.calls.at(-1).arguments[2].session, session);
  }
});
