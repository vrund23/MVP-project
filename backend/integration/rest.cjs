// Use a disposable local replica set. Never read deployment database settings.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const mongoose = require('mongoose');
const secret = () => randomBytes(32).toString('hex');

test('resource locations, partial updates, cancellation aliases and buyer history links', async t => {
  const port = Number(process.env.AUTH_TEST_PORT);
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536, 'Set AUTH_TEST_PORT');
  const dbName = 'rest_test_' + randomBytes(12).toString('hex');
  await mongoose.connect('mongodb://127.0.0.1:' + port + '/' + dbName, {
    directConnection: true, serverSelectionTimeoutMS: 3000,
  });
  t.after(async () => {
    try {
      if (mongoose.connection.name === dbName) await mongoose.connection.dropDatabase();
    } finally { await mongoose.disconnect(); }
  });
  process.env.JWT_SECRET = secret();
  process.env.OWNER_REGISTER_SECRET = secret();
  const User = require('../models/User');
  const Product = require('../models/Product');
  const Order = require('../models/Order');
  const emails = require('../services/emailService');
  const notices = require('../services/notificationService');
  for (const service of [emails, notices]) {
    for (const action of Object.keys(service)) t.mock.method(service, action, async () => {});
  }
  await Promise.all([User.init(), Product.init(), Order.init()]);
  const server = require('../app').listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;

  async function request(method, path, token, body, expected = 200) {
    const url = new URL(path, origin);
    assert.equal(url.origin, origin);
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(url, { method, headers, body: JSON.stringify(body), redirect: 'error' });
    const result = await res.json();
    assert.equal(res.status, expected, method + ' ' + url.pathname + ' returned ' + res.status);
    assert.equal(result.success, res.ok);
    const location = res.headers.get('location');
    if (expected !== 201) assert.equal(location, null);
    return { ...result, headers: res.headers, location };
  }

  async function register(role) {
    const account = await request('POST', '/api/auth/register', null, {
      name: role, email: role + '@example.test', password: secret(), role,
      ...(role === 'owner' && { ownerPasscode: process.env.OWNER_REGISTER_SECRET }),
    }, 201);
    assert.equal(account.location, '/api/auth/me');
    const profile = await request('GET', account.location, account.token);
    assert.equal(profile.user.id, account.user.id);
    return account.token;
  }
  const owner = await register('owner');
  const buyer = await register('customer');
  const input = require('../data/catalog.json')[0];
  const hidden = await request('POST', '/api/products', owner, { ...input, isAvailable: false }, 201);
  assert.equal(hidden.location, '/api/products/owner/catalog/' + hidden.data._id);
  const privateRead = await request('GET', hidden.location, owner);
  assert.equal(privateRead.data.isAvailable, false);
  assert.match(privateRead.headers.get('cache-control'), /no-store/);
  await request('GET', hidden.location, null, undefined, 401);
  await request('GET', hidden.location, buyer, undefined, 403);
  await request('GET', '/api/products/' + hidden.data._id, owner, undefined, 404);

  const product = await request('POST', '/api/products', owner, input, 201);
  assert.equal(product.location, '/api/products/' + product.data._id);
  await request('PATCH', product.location, buyer, { title: 'Forbidden' }, 403);
  await request('PATCH', product.location, owner, { title: 'Wrong', stok: 5 }, 400);
  await request('PATCH', product.location, owner, {
    title: 'Wrong', variants: [{ ...input.variants[0], stok: 5 }],
  }, 400);
  assert.equal((await request('GET', product.location)).data.title, input.title);
  await request('PATCH', product.location, owner, { title: 'New title' });
  const read = await request('GET', product.location);
  assert.equal(read.data.title, 'New title');
  assert.deepEqual(read.data.variants, product.data.variants);
  const variant = read.data.variants[0];
  const place = token => request('POST', '/api/orders', token, {
    items: [{ productId: product.data._id, variantId: variant.variantId, quantity: 1 }],
    fulfillment: { method: 'pickup', timeSlot: 'morning_10_13', deliveryDate: '2099-06-15' },
  }, 201);
  const first = await place(buyer);
  assert.equal(first.location, '/api/orders/' + first.data._id);
  assert.equal((await request('GET', first.location, buyer)).data._id, first.data._id);
  await request('PATCH', first.location, buyer, { orderStatus: 'confirmed' }, 403);
  await request('PATCH', first.location, owner, { orderStatus: 'cancelled' }, 400);
  await request('PATCH', first.location, owner, { orderStatus: 'confirmed', customer: 'other' }, 400);
  const confirmed = await request('PATCH', first.location, owner, { orderStatus: 'confirmed', paymentStatus: 'paid' });
  assert.equal(confirmed.data.orderStatus, 'confirmed');
  assert.equal(confirmed.data.payment.status, 'paid');
  await request('PUT', first.location + '/status', owner, { paymentStatus: 'paid' });
  assert.equal(notices.dispatchStatusUpdate.mock.callCount(), 1);

  const cancellation = first.location + '/cancellation';
  await request('PUT', cancellation, buyer, { reason: 'Changed plans' });
  await request('PUT', cancellation, buyer, {}, 400);
  await request('PUT', first.location + '/cancel', owner, {}, 400);
  const cancelled = (await request('GET', first.location, buyer)).data;
  assert.equal(cancelled.orderStatus, 'cancelled');
  assert.equal(cancelled.cancellationReason, 'Changed plans');
  assert.equal(notices.dispatchCancellation.mock.callCount(), 1);
  assert.equal((await request('GET', product.location)).data.variants[0].stock, variant.stock);

  // Force identical timestamps. The other account's order must never affect page boundaries.
  const second = await place(buyer);
  await place(owner);
  await Order.collection.updateMany({}, { $set: { createdAt: new Date('2030-01-01') } });
  const history = async path => {
    const result = await request('GET', path, buyer);
    assert.equal(result.total, 2);
    assert.equal(result.pages, 2);
    assert.equal(result.limit, 1);
    assert.equal(result.count, 1);
    const link = result.headers.get('link') || '';
    const links = Object.fromEntries([...link.matchAll(/<([^>]+)>;\s*rel="?(next|prev)"?/g)]
      .map(([, href, relation]) => [relation, href]));
    return { ...result, links };
  };
  const newest = await history('/api/orders/my-orders?page=1&limit=1');
  assert.equal(newest.data[0]._id, second.data._id);
  assert.deepEqual(Object.keys(newest.links), ['next']);
  const oldest = await history(newest.links.next);
  assert.equal(oldest.page, 2);
  assert.equal(oldest.data[0]._id, first.data._id);
  assert.deepEqual(Object.keys(oldest.links), ['prev']);
  assert.equal((await history(oldest.links.prev)).data[0]._id, second.data._id);
});