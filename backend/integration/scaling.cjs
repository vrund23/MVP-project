'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Types } = require('mongoose');
const storeFixture = require('../test-support/storeFixture');

test('paginated catalogs, global totals, customer spend and owner metrics', async t => {
  const { base, owner, buyer, Order, Product, User, Job } = await storeFixture(t);
  async function get(path, actor, status = 200, extra = {}) {
    const headers = actor ? { Authorization: 'Bearer ' + actor.token } : {};
    const res = await fetch(base + path, { headers: { ...headers, ...extra }, cache: 'default' });
    assert.equal(res.status, status, path);
    if (actor || status >= 400) assert.equal(res.headers.get('cache-control'), 'no-store');
    return { ...await res.json(), etag: res.headers.get('etag') };
  }
  const catalog = '/products/owner/catalog';
  for (const path of ['/products', catalog, '/orders', '/orders/customers']) {
    for (const query of ['page=0', 'page=1.5', 'limit=51', 'limit=0', 'page=9999999999999999']) {
      await get(path + '?' + query, path === '/products' ? null : owner, 400);
    }
  }
  for (const path of ['/orders/customers', '/orders/performance', '/orders?summary=dashboard']) {
    await get(path, buyer, 403);
    await get(path, null, 401);
  }
  await get('/orders?summary=unknown', owner, 400);
  await get('/orders?search=' + 'a'.repeat(101), owner, 400);
  await get('/products?search=' + 'a'.repeat(121), null, 400);
  const first = await get('/products');
  const next = await get('/products?page=2');
  const last = await get('/products?page=3');
  assert.deepEqual([first.count, next.count, last.count, last.pages, first.total], [20, 20, 11, 3, 51]);
  assert.equal(new Set([...first.data, ...next.data, ...last.data].map(p => p._id)).size, 51);
  assert.equal((await get('/products?page=4')).total, 51);
  assert.equal((await get(catalog + '?search=[0]', owner)).data[0].isAvailable, false);
  assert.equal((await get('/products?search=[0]&isAvailable=false')).count, 0);
  const item = first.data[0];
  await Product.updateOne({ _id: item._id }, { $inc: { 'variants.0.stock': -1, 'variants.0.price': 1 } });
  const changed = await get('/products', null, 200, { 'If-None-Match': first.etag });
  assert.notEqual(changed.etag, first.etag);
  assert.equal(changed.data[0].variants[0].stock, item.variants[0].stock - 1);
  await Product.updateOne({ _id: item._id }, { isAvailable: false });
  assert.equal((await get('/products', null, 200, { 'If-None-Match': changed.etag })).total, 50);

  const other = new Types.ObjectId();
  await User.collection.insertOne({ _id: other, name: 'Other', password: 'forbidden', mfaSecret: 'forbidden' });
  const rows = Array.from({ length: 24 }, (_, i) => ({
    _id: new Types.ObjectId(), customer: i === 1 ? other : buyer.id,
    createdAt: new Date('2026-01-01'), items: [{ title: 'Test [cake]' }],
    orderStatus: i === 0 ? 'cancelled' : i === 2 ? 'placed' : 'delivered',
    pricing: { totalAmount: 10.15 },
    payment: { method: i === 1 ? 'cod' : 'card', status: i === 2 ? 'pending' : 'paid', refundedPaise: i === 3 ? 500 : 0 },
  }));
  await Order.collection.insertMany(rows);
  const report = await get('/orders?limit=5&summary=dashboard', owner);
  assert.equal(report.count, 5);
  assert.equal(report.data[0].customer.email, undefined);
  assert.equal(report.data[0].payment, undefined);
  assert.equal(report.summary.totalOrders, 24);
  assert.equal(report.summary.catalogCount, 52);
  assert.equal(report.summary.onlinePaise, 21 * 1015 - 500);
  const filtered = await get('/orders?summary=counts&status=delivered&page=2&search=[cake]', owner);
  assert.deepEqual([filtered.total, filtered.count, filtered.summary.statusCounts.placed], [22, 2, 1]);
  const id = String(rows[1]._id);
  assert.equal((await get('/orders?search=' + id.slice(-8), owner)).data[0]._id, id);
  assert.equal((await get('/orders?search=' + id + '&summary=counts', owner)).total, 1);
  const customers = await get('/orders/customers?limit=1', owner);
  assert.equal(customers.pages, 2);
  assert.equal(customers.data[0].totalSpend, 208.15);
  const second = (await get('/orders/customers?limit=1&page=2', owner)).data[0];
  assert.deepEqual(second, { _id: String(other), name: 'Other', orderCount: 1, totalSpend: 10.15 });
  await Job.create({ order: rows[1]._id, event: 'sample', action: 'receipt', dueAt: new Date(Date.now() - 5000) });
  const stats = (await get('/orders/performance', owner)).data;
  assert.ok(stats.metrics.catalogDb.count >= 4 && stats.queueDelayMs >= 5000);
  assert.doesNotMatch(JSON.stringify(stats), /example.test|forbidden|cake/i);
});
