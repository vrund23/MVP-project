// Use only a disposable MongoDB replica set on loopback, never MONGODB_URI.
const assert = require('node:assert/strict');
const { testDatabase } = require('../test-support/database');
const { test } = require('node:test');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const mongoose = require('mongoose');
const secret = () => randomBytes(32).toString('hex');

test('catalog CRUD protects hidden products, reserved variants and stock', async t => {
  await testDatabase(t);
  process.env.MFA_ENCRYPTION_KEY = secret();
  Object.assign(process.env, {
    JWT_SECRET: secret(), OWNER_REGISTER_SECRET: secret(),
    RAZORPAY_KEY_ID: 'fixture', RAZORPAY_KEY_SECRET: secret(),
  });
  const User = require('../models/User');
  const Product = require('../models/Product');
  const Order = require('../models/Order');
  const emails = require('../services/emailService');
  for (const action of Object.keys(emails)) t.mock.method(emails, action, async () => {});
  t.mock.method(require('../services/notificationService'), 'dispatchOrderConfirmationAlerts', () => {});
  t.mock.method(require('../config/razorpay').orders, 'create', async () => assert.fail('Unexpected gateway call'));
  await Promise.all([User.init(), Product.init(), Order.init()]);
  const server = require('../app').listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/api';

  async function request(method, path, token, body, expected = 200) {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + path, { method, headers, body: JSON.stringify(body) });
    const result = await res.json();
    assert.equal(res.status, expected, method + ' ' + path + ' returned ' + res.status + ' ' + result.message);
    assert.equal(result.success, res.ok);
    const policy = res.headers.get('cache-control') || '';
    if (method === 'GET' && res.ok && path !== '/products/owner/catalog') {
      assert.match(policy, /\bno-cache\b|\bmax-age=0\b/);
      assert.doesNotMatch(policy, /stale-while-revalidate/);
    } else {
      assert.match(policy, /\bno-store\b/);
    }
    if (Array.isArray(result.data)) assert.equal(result.count, result.data.length);
    return result;
  }

  const register = async role => {
    const result = await request('POST', '/auth/register', null, {
      name: role, email: role + '@example.test', password: secret(), role,
      ...(role === 'owner' && { ownerPasscode: process.env.OWNER_REGISTER_SECRET }),
    }, 201);
    return role === 'owner' ? (await require('../test-support/enroll')(base, result)).token : result.token;
  };
  const owner = await register('owner');
  const buyer = await register('customer');
  const catalog = '/products/owner/catalog';
  const input = require('../data/catalog.json')[0];
  const { data: created } = await request('POST', '/products', owner, input, 201);
  const path = '/products/' + created._id;
  const update = async (body, expected) => (await request('PUT', path, owner, body, expected)).data;
  for (const [token, denied] of [[null, 401], [buyer, 403]]) {
    await request('GET', catalog, token, undefined, denied);
    await request('POST', '/products', token, input, denied);
    await request('PUT', path, token, { title: 'Unauthorized' }, denied);
    await request('DELETE', path, token, undefined, denied);
  }
  const missing = '/products/' + new mongoose.Types.ObjectId();
  await request('GET', missing, null, undefined, 404);
  await request('PUT', missing, owner, { title: 'Missing' }, 404);
  await request('DELETE', missing, owner, undefined, 404);
  assert.deepEqual((await request('GET', '/products')).data.map(p => p._id), [created._id]);
  assert.equal((await request('GET', path)).data.title, input.title);
  assert.deepEqual((await request('GET', catalog, owner)).data.map(p => p._id), [created._id]);
  const edit = await update({ title: 'New name', expectedUpdatedAt: created.updatedAt });
  assert.equal(edit.title, 'New name');
  assert.deepEqual(edit.variants, created.variants);
  await update({ title: 'Invalid', expectedUpdatedAt: 'not-a-date' }, 400);
  await update({ title: 'Stale', expectedUpdatedAt: created.updatedAt }, 409);
  assert.equal((await request('GET', path)).data.title, edit.title);

  // Clearing an optional attribute must not erase other product fields.
  const withLevels = await update({ cakeLevels: 2 });
  const cleared = await update({ cakeLevels: null, expectedUpdatedAt: withLevels.updatedAt });
  assert.equal(cleared.cakeLevels, undefined);
  assert.equal(cleared.title, edit.title);
  const [first, second] = created.variants;
  const cart = {
    items: [{ productId: created._id, variantId: first.variantId, quantity: 2 }],
    fulfillment: { method: 'pickup', timeSlot: 'morning_10_13', deliveryDate: '2099-06-15' },
  };
  const { data: order } = await request('POST', '/orders', buyer, cart, 201);
  const orderPath = '/orders/' + order._id;
  await update({ variants: cleared.variants, expectedUpdatedAt: cleared.updatedAt }, 409);
  const removeReserved = { variants: [input.variants[1]] };
  await update(removeReserved, 409);
  await request('PUT', orderPath + '/status', owner, { orderStatus: 'confirmed' });
  await update(removeReserved, 409);

  // An edit can reorder variants and omit stock. Match the reserved line by ID.
  const variants = input.variants.map(({ stock, ...rest }) => rest).reverse();
  const reordered = await update({ variants });
  assert.deepEqual(reordered.variants.map(v => v._id), [second._id, first._id]);
  assert.deepEqual(reordered.variants.map(v => v.stock), [second.stock, first.stock - 2]);
  const beforeHide = await fetch(base + path);
  const tag = beforeHide.headers.get('etag');
  assert.ok(tag);
  await beforeHide.json();
  const conditional = () => fetch(base + path, { cache: 'force-cache', headers: { 'If-None-Match': tag } });
  assert.equal((await conditional()).status, 304);
  const hidden = (await request('DELETE', path, owner)).data;
  const noLongerVisible = await conditional();
  assert.equal(noLongerVisible.status, 404);
  assert.equal((await noLongerVisible.json()).data, undefined);
  assert.equal(hidden._id, created._id);
  assert.equal(hidden.isAvailable, false);
  const privateList = (await request('GET', catalog, owner)).data;
  assert.deepEqual(privateList.map(p => [p._id, p.isAvailable]), [[created._id, false]]);
  assert.equal((await request('GET', '/products')).data.length, 0);
  for (const token of [null, buyer, owner]) {
    assert.equal((await request('GET', '/products?includeHidden=true', token)).data.length, 0);
    await request('GET', path, token, undefined, 404);
  }
  await request('POST', '/orders', buyer, cart, 404);
  await request('PUT', orderPath + '/cancel', buyer, {});
  await request('PUT', orderPath + '/cancel', owner, {}, 400);
  const stored = await Product.findById(created._id).lean();
  assert.equal(stored.isAvailable, false);
  assert.deepEqual(stored.variants.map(v => v.stock), [second.stock, first.stock]);
  assert.equal((await update({ isAvailable: true })).isAvailable, true);
  assert.equal((await request('GET', path)).data._id, created._id);
  assert.deepEqual((await request('GET', '/products')).data.map(p => p._id), [created._id]);
  // Let checkout commit after a removal passes its initial reservation check.
  // Retrying the conflicted transaction must observe the new reservation.
  const write = Product.findByIdAndUpdate;
  let racingOrder;
  const interleave = t.mock.method(Product, 'findByIdAndUpdate', async function (...args) {
    if (!racingOrder) racingOrder = (await request('POST', '/orders', buyer, cart, 201)).data;
    return write.apply(this, args);
  });
  await update(removeReserved, 409);
  interleave.mock.restore();
  assert.equal((await Product.findById(created._id)).variants.length, 2);
  await request('PUT', '/orders/' + racingOrder._id + '/cancel', owner, {});
  assert.deepEqual((await update(removeReserved)).variants.map(v => v.variantId), [second.variantId]);
  assert.equal((await Order.findById(order._id)).items[0].variantId, first.variantId);
});

test('catalog validators track price, stock, visibility and filtered results', async t => {
  await testDatabase(t);
  const Product = require('../models/Product');
  const product = await Product.create(require('../data/catalog.json')[0]);
  const server = require('../app').listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/api/products?category=' + product.category;
  let tag;
  async function read(status) {
    const response = await fetch(url, { cache: 'force-cache', headers: tag ? { 'If-None-Match': tag } : {} });
    assert.equal(response.status, status);
    assert.match(response.headers.get('cache-control'), /must-revalidate/);
    const next = response.headers.get('etag');
    assert.ok(next);
    if (status === 304) {
      assert.equal(next, tag);
      assert.equal(await response.text(), '');
      return;
    }
    assert.notEqual(next, tag);
    tag = next;
    return (await response.json()).data;
  }
  const [initial] = await read(200);
  await read(304);
  const price = initial.variants[0].price + 1;
  await Product.updateOne({ _id: product._id }, { $set: { 'variants.0.price': price } });
  assert.equal((await read(200))[0].variants[0].price, price);
  const stock = initial.variants[0].stock + 1;
  await Product.updateOne({ _id: product._id }, { $set: { 'variants.0.stock': stock } });
  assert.equal((await read(200))[0].variants[0].stock, stock);
  await Product.updateOne({ _id: product._id }, { $set: { isAvailable: false } });
  assert.deepEqual(await read(200), []);
  await Product.updateOne({ _id: product._id }, { $set: { isAvailable: true } });
  assert.equal((await read(200))[0]._id, initial._id);
  await read(304);
});
