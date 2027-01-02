import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api } from '../src/api.js';
import { createCheckout, canPay, slotAvailable, loadGateway } from '../src/checkout.js';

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

test('pickup sends the expected subtotal but repricing cannot duplicate a lost order', async t => {
  storage(t);
  const keys = [];
  t.mock.method(api, 'createOrder', async (payload, key) => {
    keys.push(key);
    assert.equal(payload.expectedItemsPaise, keys.length === 1 ? 20050 : 22500);
    if (keys.length === 1) throw new Error('lost response');
    return { success: true, data: { _id: 'saved' } };
  });
  await assert.rejects(createCheckout('buyer').place({ ...cart, expectedItemsPaise: 20050 }), /lost response/);
  await createCheckout('buyer').place({ ...cart, expectedItemsPaise: 22500 });
  assert.equal(keys[0], keys[1]);
});

test('pickup and delivery use the slot start in India at the exact preparation boundary', () => {
  const day = '2027-01-02';
  const morning = Date.parse('2027-01-02T04:30:00Z');
  assert.equal(slotAvailable(day, 10, 0, morning + 1), false);
  assert.equal(slotAvailable(day, 14, 4, morning), true);
  assert.equal(slotAvailable(day, 14, 4, morning + 1), false);
  assert.equal(slotAvailable(day, 18, 8, morning), true);
  assert.equal(slotAvailable('2027-01-03', 10, 24, morning), true);
});

const gateway = {
  internalOrderId: 'id', amount: 20050, currency: 'INR', keyId: 'fixture', razorpayOrderId: 'order_abc',
};

test('a mismatched gateway response never opens a payment window', async t => {
  const checkout = createCheckout('buyer');
  const order = { _id: 'id', pricing: { totalAmount: 200.5 } };
  const invalid = [{ internalOrderId: 'other' }, { amount: 20100 }, { currency: 'USD' },
    { keyId: '' }, { razorpayOrderId: '' }];
  t.mock.method(api, 'createRazorpayOrder', async () => ({
    success: true, data: { ...gateway, ...invalid.shift() },
  }));
  while (invalid.length) {
    await assert.rejects(checkout.pay(order, () => assert.fail('opened gateway')), /payment details/);
  }
});

test('payment verification retries use the original order and never reopen the gateway', async t => {
  const values = storage(t);
  const view = createCheckout('buyer');
  const calls = [];
  const signed = { razorpay_order_id: 'order_abc', razorpay_payment_id: 'pay_abc', razorpay_signature: 'signature' };
  const order = { _id: 'id', pricing: { totalAmount: 200.5 }, orderStatus: 'placed', payment: { method: 'card', status: 'pending' } };
  assert.ok(canPay(order));
  assert.ok(!canPay({ ...order, orderStatus: 'cancelled' }));
  assert.ok(!canPay({ ...order, payment: { method: 'cod', status: 'pending' } }));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([new URL(url).pathname, JSON.parse(options.body)]);
    if (calls.length === 1) return Response.json({ success: true, data: gateway });
    if (calls.length === 2) return Response.json({ success: false, message: 'Unavailable' }, { status: 503 });
    return Response.json({ success: true, data: { ...order, payment: { ...order.payment, status: 'paid' } } });
  });
  const first = view.pay(order, () => signed);
  assert.equal(view.pay(order, () => assert.fail('duplicate window')), first);
  await assert.rejects(first, { status: 503 });
  assert.ok(view.needsVerification(order._id));
  assert.equal(values.size, 0);
  const paid = await view.pay(order, () => assert.fail('second payment attempt'));
  assert.deepEqual(calls, [
    ['/api/payments/create-order', { orderId: order._id }],
    ['/api/payments/verify', { internalOrderId: order._id, ...signed }],
    ['/api/payments/verify', { internalOrderId: order._id, ...signed }],
  ]);
  assert.ok(!canPay(paid));
  assert.ok(!view.needsVerification(order._id));
});

test('Razorpay loads once on demand and a failed load can be retried', async t => {
  const { readFile } = await import('node:fs/promises');
  assert.doesNotMatch(await readFile(new URL('../index.html', import.meta.url), 'utf8'), /checkout\.razorpay/);
  const scripts = [];
  globalThis.window = {};
  globalThis.document = {
    createElement: () => ({ remove() { this.removed = true; } }),
    head: { appendChild: script => scripts.push(script) },
  };
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  const first = loadGateway();
  assert.equal(loadGateway(), first);
  assert.equal(scripts[0].src, 'https://checkout.razorpay.com/v1/checkout.js');
  scripts[0].onerror();
  await assert.rejects(first, /order is saved/);
  assert.ok(scripts[0].removed);
  const retry = loadGateway();
  window.Razorpay = class {};
  scripts[1].onload();
  assert.equal(await retry, window.Razorpay);
  assert.equal(await loadGateway(), window.Razorpay);
  assert.equal(scripts.length, 2);
});
