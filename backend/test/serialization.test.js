const { test, before, after, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { mockAccounts } = require('../test-support/accounts');
const Product = require('../models/Product');
const Order = require('../models/Order');
const notification = require('../services/notificationService');
const { apiLimiter, checkoutLimiter } = require('../middleware/rateLimiter');

const previousSecret = process.env.JWT_SECRET;
const customerId = '0123456789abcdef01234567';
const productId = '123456789abcdef012345678';
const product = {
  _id: productId, title: 'Truffle', leadTimeHours: 24, isAvailable: true,
  variants: [{ variantId: 'v1', label: 'Bento', price: 220, stock: 10 }],
};
const notes = {
  cakeMessage: 'Happy birthday, Zoë 🎂', greetingCardMessage: 'With love,\nमाँ & Dad',
  dietaryNote: 'Eggless · nut allergy',
};
const address = {
  recipientName: 'Zoë', recipientPhone: '00123456789', street: '1A, Cake St',
  city: 'Mumbai', pincode: '411001',
};
function checkout() {
  return {
    deliveryQuote: { itemsPaise: 44000, feePaise: 5000 },
    items: [{ productId, variantId: 'v1', quantity: 2 }],
    fulfillment: {
      deliveryDate: '2096-02-29T10:00:00+05:30', timeSlot: 'morning_10_13',
      method: 'delivery', shippingAddress: { ...address },
    },
    customizations: { ...notes },
  };
}

let server, base, stock, save, tokens;
before(async () => {
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  process.env.RAZORPAY_KEY_ID = 'fixture';
  process.env.RAZORPAY_KEY_SECRET = randomBytes(32).toString('hex');
  tokens = mockAccounts(mock);
  mock.method(require('../models/DeliverySettings'), 'findById', () => ({
    lean: async () => ({ zones: [{ enabled: true, pincodes: ['411001'], feePaise: 5000, minimumPaise: 0, freeFromPaise: null }] }),
  }));
  mock.method(notification, 'dispatchOrderConfirmationAlerts', () => {});
  mock.method(require('../models/Job'), 'insertMany', async () => []);
  mock.method(Order.db, 'transaction', async fn => fn({}));
  mock.method(Product, 'findById', async () => product);
  stock = mock.method(Product, 'updateOne', async () => ({ modifiedCount: 1 }));
  save = mock.method(Order.prototype, 'save', async function () {
    await this.validate();
    return this;
  });
  server = require('../app').listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}/api`;
});

beforeEach(async () => {
  await apiLimiter.resetKey('127.0.0.1');
  await checkoutLimiter.resetKey('127.0.0.1');
  stock.mock.resetCalls();
  save.mock.resetCalls();
});

after(() => {
  server?.close();
  mock.restoreAll();
  if (previousSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousSecret;
});

async function send(path, body, method = 'POST', role = 'customer') {
  const token = tokens[role];
  const response = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: response.status, ...await response.json() };
}

test('checkout preserves IDs, UTC instants, Unicode notes, leading zeros and numeric prices', async () => {
  const slots = ['morning_10_13', 'afternoon_14_17', 'evening_18_21'];
  for (const [i, method] of ['cod', 'online_upi', 'card'].entries()) {
    const input = checkout();
    input.paymentMethod = method;
    input.fulfillment.timeSlot = slots[i];
    input.items[0].price = 1;
    const { status, data } = await send('/orders', input);
    assert.equal(status, 201);
    assert.equal(data.customer, customerId);
    assert.equal(data.items[0].product, productId);
    assert.equal(data.items[0].quantity, 2);
    assert.equal(data.pricing.totalAmount, 490);
    assert.deepEqual(data.customizations, notes);
    assert.deepEqual(data.fulfillment.shippingAddress, address);
    assert.equal(data.fulfillment.timeSlot, slots[i]);
    assert.equal(data.fulfillment.deliveryDate, '2096-02-29T04:30:00.000Z');
    assert.equal(data.payment.method, method);
  }
  assert.equal(stock.mock.callCount(), 3);
});

test('pickup accepts a calendar day without a shipping address and defaults to COD', async () => {
  const input = checkout();
  input.fulfillment = { method: 'pickup', timeSlot: 'evening_18_21', deliveryDate: '2096-02-29' };
  const { status, data } = await send('/orders', input);
  assert.equal(status, 201);
  assert.equal(data.fulfillment.deliveryDate, '2096-02-29T00:00:00.000Z');
  assert.equal(data.payment.method, 'cod');
  assert.equal(data.pricing.totalAmount, 440);
});

test('invalid cart item shapes and quantities never reach a stock write', async () => {
  const item = checkout().items[0];
  for (const bad of [null, {}, { ...item, productId: [productId] },
    ...[-1, 0, 1.5, '2', true, [1], null].map(quantity => ({ ...item, quantity }))]) {
    const r = await send('/orders', { ...checkout(), items: [item, bad] });
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
  assert.equal(stock.mock.callCount(), 0);
  assert.equal(save.mock.callCount(), 0);
});

test('invalid fulfillment and customization data is rejected before stock changes', async () => {
  const { fulfillment } = checkout();
  for (const invalid of [
    { fulfillment: { ...fulfillment, timeSlot: 'late' } },
    { fulfillment: { ...fulfillment, deliveryDate: '2097-02-29' } },
    { fulfillment: { ...fulfillment, deliveryDate: '2096-02-29T10:00:00' } },
    { fulfillment: { ...fulfillment, deliveryDate: ['2096-02-29'] } },
    { fulfillment: { ...fulfillment, deliveryDate: '2000-01-01' } },
    { fulfillment: { ...fulfillment, shippingAddress: { pincode: 123 } } },
    { customizations: { dietaryNote: ['eggless'] } },
    { customizations: { cakeMessage: 'a'.repeat(51) } },
    { customizations: { greetingCardMessage: 'b'.repeat(201) } },
    { paymentMethod: 'cash-later' },
  ]) {
    const r = await send('/orders', { ...checkout(), ...invalid });
    assert.equal(r.status, 400, JSON.stringify(invalid));
    assert.equal(stock.mock.callCount(), 0);
    assert.equal(save.mock.callCount(), 0);
  }
});

test('non-text cancellation reasons cannot cause restocking', async (t) => {
  const lookup = t.mock.method(Order, 'findById', () => null);
  const r = await send('/orders/123/cancel', { reason: ['test'] }, 'PUT');
  assert.equal(r.status, 400);
  assert.equal(lookup.mock.callCount(), 0);
  assert.equal(stock.mock.callCount(), 0);
});

test('registration and payment fields reject non-text values before database access', async (t) => {
  const user = t.mock.method(require('../models/User'), 'findOne', () => null);
  const order = t.mock.method(Order, 'findById', () => null);
  const registration = { name: 'Demo', email: 'demo@example.test', password: 'fixture', phone: 123 };
  assert.equal((await send('/auth/register', registration)).status, 400);
  assert.equal((await send('/payments/create-order', { orderId: [productId] })).status, 400);
  const payment = {
    internalOrderId: [productId], razorpay_order_id: 'order', razorpay_payment_id: 'payment',
    razorpay_signature: 'fixture',
  };
  assert.equal((await send('/payments/verify', payment)).status, 400);
  assert.equal(user.mock.callCount(), 0);
  assert.equal(order.mock.callCount(), 0);
});

test('catalog products preserve their fields when submitted as JSON', async (t) => {
  const create = t.mock.method(Product, 'create', async input => {
    const doc = new Product(input);
    await doc.validate();
    return doc;
  });
  for (const product of require('../data/catalog.json')) {
    const result = await send('/products', product, 'POST', 'owner');
    assert.equal(result.status, 201, product.title);
    assert.deepEqual(create.mock.calls.at(-1).arguments[0], product);
    assert.equal(result.data.title, product.title);
    assert.deepEqual(result.data.variants.map(v => v.imageUrl), product.variants.map(v => v.imageUrl));
  }
});

test('only correctly typed product updates are sent to Mongoose', async (t) => {
  const update = t.mock.method(Product, 'findByIdAndUpdate', async (id, body) => body);
  for (const data of [
    { isAvailable: 'false' }, { leadTimeHours: false }, { dietaryTags: 'eggless' },
    { variants: {} }, { variants: [{ price: '25', stock: 1 }] },
    { variants: [{ stock: 0.5 }] }, { variants: [{ imageUrl: 'data:image/png;base64,dGVzdA==' }] },
    '{"leadTimeHours":1e400}',
    '{"leadTimeHours":2,"nested":{"constructor":1}}',
    '{"leadTimeHours":2,"nested":{"$invalid":1}}',
    '{"leadTimeHours":2,"nested.field":1}',
  ]) {
    const r = await send('/products/' + productId, data, 'PUT', 'owner');
    assert.equal(r.status, 400);
  }
  assert.equal(update.mock.callCount(), 0);
  const valid = { isAvailable: false, leadTimeHours: 0, dietaryTags: [] };
  const r = await send('/products/' + productId, valid, 'PUT', 'owner');
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, valid);
});

test('lean catalog results omit internal metadata, including nested fields', async (t) => {
  t.mock.method(Product, 'find', () => ({
    select() { return this; }, sort() { return this; },
    lean: async () => [{
      _id: productId, __v: 1, password: 'private', passwordHash: 'private',
      variants: [{ label: 'Mini', __v: 2, ownerPasscode: 'private', razorpay_signature: 'private' }],
    }],
  }));
  const response = await fetch(base + '/products');
  const result = await response.json();
  assert.deepEqual(result.data, [{ _id: productId, variants: [{ label: 'Mini' }] }]);
});
