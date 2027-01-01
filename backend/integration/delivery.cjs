'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const storeFixture = require('../test-support/storeFixture');

test('self-managed delivery uses saved zones and protects checkout totals', async t => {
  const { base, owner, buyer, products, Order, Product, Job, gateway } = await storeFixture(t);
  const product = products[1];
  const variant = product.variants[0];
  const item = { productId: product.id, variantId: variant.variantId, quantity: 1 };
  const subtotal = Math.round(variant.price * 100);
  const stock = async () => (await Product.findById(product.id)).variants[0].stock;
  const zones = '/delivery/zones';
  const preview = '/delivery/quote';
  const pin = '411001';
  const local = { name: 'Central', enabled: true, pincodes: [pin, '411002'],
    feePaise: 3525, minimumPaise: subtotal, freeFromPaise: 2 * subtotal };
  const outer = { ...local, name: 'Outer', pincodes: ['411003'], feePaise: 8500,
    minimumPaise: 0, freeFromPaise: null };
  const body = {
    items: [item], paymentMethod: 'cod',
    fulfillment: { method: 'delivery', timeSlot: 'morning_10_13', deliveryDate: '2099-06-15',
      shippingAddress: { recipientName: 'Recipient', recipientPhone: '9876543210',
        street: 'Test Lane', city: 'Pune', pincode: pin } },
    customizations: { cakeMessage: 'Enjoy', dietaryNote: 'Nut allergy', greetingCardMessage: 'For you' },
  };
  async function request(path, actor, input, expected = 200, key) {
    const headers = { 'Content-Type': 'application/json' };
    if (actor) headers.Authorization = 'Bearer ' + actor.token;
    if (key) headers['Idempotency-Key'] = key;
    const method = input ? (path === zones ? 'PUT' : 'POST') : 'GET';
    const response = await fetch(base + path, { method, headers, body: input ? JSON.stringify(input) : undefined });
    const json = await response.json();
    assert.equal(response.status, expected, method + ' ' + path + ' ' + json.message);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return json.data;
  }
  const settings = (revision, ...rows) => request(zones, owner, { revision, zones: rows });
  const quote = (pincode, quantity = 1, status = 200) => request(preview, buyer, {
    pincode, items: [{ ...item, quantity, price: 1 }], itemsPaise: 9999999,
  }, status);
  const checkout = (data, status, key = randomUUID()) => request('/orders', buyer, { ...body, ...data }, status, key);

  await t.test('owner permissions, no implicit delivery area, strict PIN and fee validation', async () => {
    for (const [actor, code] of [[null, 401], [buyer, 403]]) {
      await request(zones, actor, null, code);
      await request(zones, actor, { revision: 0, zones: [local] }, code);
    }
    await request(preview, null, {}, 401);
    assert.deepEqual(await request(zones, owner), { revision: 0, zones: [] });
    await quote(pin, 1, 422);
    await checkout({ deliveryFee: 0 }, 422);
    for (const value of ['12345', '010101', 411001, { $ne: '' }]) await quote(value, 1, 400);
    for (const patch of [{ enabled: 'true' }, { feePaise: -1 }, { feePaise: 12.2 },
      { minimumPaise: '1' }, { freeFromPaise: 1 }, { pincodes: ['40001'] },
      { pincodes: [] }, { pincodes: [pin, pin] }, { name: ' ' }, { unknown: 1 }]) {
      await request(zones, owner, { revision: 0, zones: [{ ...local, ...patch }] }, 400);
    }
    await request(zones, owner, { revision: 0, zones: [local, { ...local, enabled: false }] }, 400);
    const saved = await settings(0, local, outer);
    assert.deepEqual(saved, { revision: 1, zones: [local, outer] });
    await request(zones, owner, { revision: 0, zones: [] }, 409);
    assert.deepEqual(await request(zones, owner), saved);
  });

  await t.test('per-PIN fees, thresholds, disabled zones and stale previews before any writes', async () => {
    const rate = await quote(pin);
    assert.deepEqual(rate, { feePaise: 3525, itemsPaise: subtotal, freeFromPaise: 2 * subtotal });
    assert.equal((await quote('411002', 2)).feePaise, 0);
    assert.equal((await quote('411003', 3)).feePaise, 8500);
    await quote('411004', 1, 422);
    await checkout({}, 409);
    await checkout({ deliveryQuote: { ...rate, feePaise: 0 } }, 409);
    await checkout({ deliveryQuote: { ...rate, itemsPaise: 1 } }, 409);
    await settings(1, { ...local, feePaise: 6000 });
    await checkout({ deliveryQuote: rate }, 409);
    await settings(2, { ...local, minimumPaise: subtotal + 1 });
    await quote(pin, 1, 422);
    await checkout({ deliveryQuote: rate }, 422);
    await settings(3, { ...local, enabled: false });
    await quote(pin, 1, 422);
    await checkout({ deliveryQuote: rate }, 422);
    assert.equal(await stock(), variant.stock);
    assert.equal(await Order.countDocuments(), 0);
    assert.equal(await Job.countDocuments(), 0);
    assert.equal(gateway.mock.callCount(), 0);
  });

  await t.test('COD, verified gateway amount, free delivery, unchanged retry and free pickup', async () => {
    await settings(4, local, outer);
    const key = randomUUID();
    const rate = await quote(pin);
    const cod = await checkout({ deliveryQuote: rate, pricing: { totalAmount: 0 } }, 201, key);
    assert.equal(cod.pricing.deliveryFee, 35.25);
    assert.equal(cod.pricing.totalAmount, (subtotal + 3525) / 100);
    assert.equal(cod.customizations.dietaryNote, 'Nut allergy');
    const online = await checkout({ paymentMethod: 'card', deliveryQuote: rate }, 201);
    await request('/payments/create-order', buyer, { orderId: online._id });
    assert.equal(gateway.mock.calls[0].arguments[0].amount, subtotal + 3525);
    const free = await checkout({ items: [{ ...item, quantity: 2 }], deliveryQuote: await quote(pin, 2) }, 201);
    assert.equal(free.pricing.deliveryFee, 0);
    await settings(5);
    const retry = await checkout({ deliveryQuote: { ...rate, feePaise: 9000 } }, 200, key);
    assert.equal(retry._id, cod._id);
    assert.deepEqual(retry.pricing, cod.pricing);
    const pickup = await checkout({ fulfillment: { ...body.fulfillment, method: 'pickup', shippingAddress: undefined } }, 201);
    assert.equal(pickup.pricing.deliveryFee, 0);
    assert.equal(await stock(), variant.stock - 5);
    assert.equal(await Order.countDocuments(), 4);
  });
});
