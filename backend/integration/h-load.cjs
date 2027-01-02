const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fixture = require('../test-support/storeFixture');

test('a burst for the final cake cannot oversell or replenish twice', async (t) => {
  const { base, products, Product, buyer, Order, Job, gateway } = await fixture(t);
  const product = products[1];
  await Product.updateOne({ _id: product.id }, { $set: { 'variants.0.stock': 1 } });
  const stock = async () => (await Product.findById(product.id).lean()).variants[0].stock;
  const headers = { Authorization: 'Bearer ' + buyer.token, 'Content-Type': 'application/json' };
  const body = JSON.stringify({
    items: [{ productId: product.id, variantId: product.variants[0].variantId, quantity: 1 }],
    paymentMethod: 'cod',
    fulfillment: { method: 'pickup', timeSlot: 'evening_18_21', deliveryDate: '2099-09-01' },
  });
  const attempt = async (key) => {
    const res = await fetch(base + '/orders', {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': key },
      body,
      signal: AbortSignal.timeout(10000),
    });
    return { key, status: res.status, body: await res.json() };
  };
  const burst = await Promise.all(Array.from({ length: 9 }, () => attempt(randomUUID())));
  const winners = burst.filter((row) => row.status === 201);
  assert.equal(winners.length, 1);
  assert.ok(burst.every((row) => [201, 400, 409].includes(row.status)));
  const [winner] = winners;
  const id = winner.body.data._id;
  const retries = await Promise.all(Array.from({ length: 5 }, () => attempt(winner.key)));
  assert.ok(retries.every((row) => row.status === 200 && row.body.data._id === id));
  assert.equal(await Order.countDocuments(), 1);
  assert.equal(await stock(), 0);
  assert.equal(gateway.mock.callCount(), 0);
  const cancellations = await Promise.all(
    Array.from({ length: 5 }, async () => {
      const response = await fetch(base + '/orders/' + id + '/cancellation', {
        method: 'PUT',
        headers,
        body: '{}',
      });
      return response.status;
    }),
  );
  assert.ok(cancellations.includes(200));
  assert.ok(cancellations.every((status) => [200, 400, 409].includes(status)));
  assert.equal((await Order.findById(id)).orderStatus, 'cancelled');
  assert.equal(await stock(), 1);
  assert.equal(await Job.countDocuments({ order: id, action: 'cancellation' }), 1);
  t.diagnostic('9 simultaneous purchases, 5 duplicate submissions, 5 cancel requests, one restock.');
});
