'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const http = require('node:http');
const { test } = require('node:test');
const { gunzipSync, brotliDecompressSync } = require('node:zlib');
const storeFixture = require('./storeFixture');

// Read raw bytes so transparent fetch decompression cannot distort wire sizes.
function raw(url, encoding, etag) {
  return new Promise((resolve, reject) => {
    const headers = { 'Accept-Encoding': encoding };
    if (etag) headers['If-None-Match'] = etag;
    http.get(url, { headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

async function measure(count, concurrency, action) {
  const times = [];
  let next = 0;
  const start = performance.now();
  const workers = Array.from({ length: concurrency }, async () => {
    while (next < count) {
      const index = next++;
      const before = performance.now();
      await action(index);
      times.push(performance.now() - before);
    }
  });
  const results = await Promise.allSettled(workers);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  times.sort((a, b) => a - b);
  return { count, concurrency, p95Ms: +times[Math.ceil(.95 * count) - 1].toFixed(2),
    requestsPerSecond: Math.round(count * 1000 / (performance.now() - start)) };
}

test('isolated catalog and checkout performance with provider doubles', async t => {
  require('../logger').setLevel('error');
  const { base, buyer, products, gateway, emails, Order, Product, Job } = await storeFixture(t);
  const url = base + '/products?category=cakes&limit=12';
  const plain = await raw(url, 'identity');
  assert.equal(plain.status, 200);
  assert.ok(plain.headers.etag);
  const bytes = { identity: plain.body.length };
  for (const [encoding, decompress] of [['gzip', gunzipSync], ['br', brotliDecompressSync]]) {
    const response = await raw(url, encoding);
    assert.equal(response.headers['content-encoding'], encoding);
    assert.deepEqual(decompress(response.body), plain.body);
    bytes[encoding] = response.body.length;
    assert.ok(bytes[encoding] < bytes.identity);
    const fresh = await raw(url, encoding, plain.headers.etag);
    assert.equal(fresh.status, 304);
    assert.equal(fresh.body.length, 0);
  }
  assert.equal((await raw(base + '/health', 'gzip')).headers['content-encoding'], undefined);
  const cpu = process.cpuUsage();
  const catalog = await measure(48, 6, async i => {
    const res = await fetch(url + '&page=' + (1 + i % 5));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).total, 51);
  });
  async function post(path, body, expected) {
    const response = await fetch(base + path, {
      method: 'POST', headers: { Authorization: 'Bearer ' + buyer.token,
        'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, expected, path);
    return (await response.json()).data;
  }
  const checkout = await measure(8, 4, async i => {
    const product = products[1 + i % 4];
    const order = await post('/orders', {
      items: [{ productId: product.id, variantId: product.variants[0].variantId, quantity: 1 }],
      fulfillment: { method: 'pickup', timeSlot: 'morning_10_13', deliveryDate: '2099-06-15' },
      paymentMethod: i === 0 ? 'online_upi' : 'cod',
    }, 201);
    if (i === 0) await post('/payments/create-order', { orderId: order._id }, 200);
  });
  // Generous CI guardrails for the local fixture. Revisit after collecting runner baselines.
  assert.ok(catalog.p95Ms < 2000, 'Catalog p95 exceeded 2 seconds');
  assert.ok(checkout.p95Ms < 5000, 'Checkout p95 exceeded 5 seconds');
  assert.equal(await Order.countDocuments(), 8);
  for (const product of products.slice(1, 5)) {
    const stored = await Product.findById(product.id).lean();
    assert.equal(stored.variants[0].stock, product.variants[0].stock - 2);
  }
  assert.equal(gateway.mock.callCount(), 1);
  const oldest = await Job.findOne({ state: 'queued' }).sort({ dueAt: 1 }).lean();
  const delayMs = Date.now() - oldest.dueAt.getTime();
  await require('../services/jobWorker').runBatch();
  assert.equal(emails.sendCustomerOrderReceipt.mock.callCount(), 7);
  assert.equal(await Job.countDocuments({ state: 'failed' }), 0);
  const usage = process.cpuUsage(cpu);
  const { metrics, rssBytes } = require('../services/performance').snapshot();
  assert.equal(metrics.checkout.count, 8);
  assert.equal(metrics.http.failures, 0);
  t.diagnostic(JSON.stringify({ bytes, catalog, checkout, delayMs, rssBytes,
    cpuMs: (usage.user + usage.system) / 1000, metrics }));
});
