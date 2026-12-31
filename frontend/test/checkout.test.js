import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api } from '../src/api.js';
import { createCheckout, canPay } from '../src/checkout.js';

const cart = {
  items: [{ productId: 'cake', variantId: 'small', quantity: 1 }, { productId: 'gift', variantId: 'box', quantity: 1 }],
  customizations: { dietaryNote: 'Nut allergy' }, paymentMethod: 'cod',
};

function storage(t, blocked = false) {
  const values = new Map();
  for (const [name, value] of Object.entries({
    localStorage: { getItem: () => 'session', setItem() {} },
    sessionStorage: {
      getItem: key => values.get(key) ?? null,
      setItem: (key, entry) => values.set(key, entry),
      removeItem: key => values.delete(key),
    },
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, {
      configurable: true,
      get() {
        if (blocked && name === 'sessionStorage') throw new Error('blocked');
        return value;
      },
    });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete globalThis[name];
    });
  }
  return values;
}

test('the latest unacknowledged checkout survives refresh without storing its contents', async t => {
  const values = storage(t);
  const keys = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (_url.endsWith('/auth/login')) return Response.json({ success: true, user: { id: 'buyer' },
      token: 'fixture', sessionId: 'session', expiresIn: 900 });
    assert.equal(options.headers.Authorization, 'Bearer fixture');
    keys.push(options.headers['Idempotency-Key']);
    if (keys.length <= 2) throw new Error('lost');
    return Response.json({ success: true, data: { _id: 'saved' } });
  });
  await api.login({});
  await assert.rejects(createCheckout('buyer').place(cart), /connection/);
  assert.equal(values.size, 1);
  assert.doesNotMatch([...values.values()].join(''), /Nut allergy|fixture|cake/);
  await assert.rejects(createCheckout('other').place(cart), /connection/);
  const view = createCheckout('buyer');
  await view.place({ ...cart, items: cart.items.toReversed() });
  await view.place(cart);
  assert.match(keys[0], /^[A-Za-z0-9._:-]{16,128}$/);
  assert.equal(keys[0], keys[2]);
  assert.notEqual(keys[0], keys[1]);
  assert.notEqual(keys[0], keys[3]);
});

test('blocked storage still allows concurrent retries and changed choices get a fresh key', async t => {
  storage(t, true);
  const keys = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    keys.push(options.headers['Idempotency-Key']);
    throw new Error('lost');
  });
  const view = createCheckout('buyer');
  await Promise.all([0, 1].map(() => assert.rejects(view.place(cart), /connection/)));
  await assert.rejects(view.place({ ...cart, paymentMethod: 'card' }), /connection/);
  assert.ok(keys[0]);
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[0], keys[2]);
});

test('payment verification retries use the original order and never reopen the gateway', async t => {
  const values = storage(t);
  const view = createCheckout('buyer');
  const calls = [];
  const signed = { razorpay_order_id: 'order_abc', razorpay_payment_id: 'pay_abc', razorpay_signature: 'signature' };
  const order = { _id: 'id', orderStatus: 'placed', payment: { method: 'card', status: 'pending' } };
  assert.ok(canPay(order));
  assert.ok(!canPay({ ...order, orderStatus: 'cancelled' }));
  assert.ok(!canPay({ ...order, payment: { method: 'cod', status: 'pending' } }));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([new URL(url).pathname, JSON.parse(options.body)]);
    if (calls.length === 1) return Response.json({ success: true, data: {} });
    if (calls.length === 2) return Response.json({ success: false, message: 'Unavailable' }, { status: 503 });
    return Response.json({ success: true, data: { ...order, payment: { ...order.payment, status: 'paid' } } });
  });
  await assert.rejects(view.pay(order._id, () => signed), { status: 503 });
  assert.ok(view.needsVerification(order._id));
  assert.equal(values.size, 0);
  const paid = await view.pay(order._id, () => assert.fail('second payment attempt'));
  assert.deepEqual(calls, [
    ['/api/payments/create-order', { orderId: order._id }],
    ['/api/payments/verify', { internalOrderId: order._id, ...signed }],
    ['/api/payments/verify', { internalOrderId: order._id, ...signed }],
  ]);
  assert.ok(!canPay(paid));
  assert.ok(!view.needsVerification(order._id));
});
