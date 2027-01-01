const { test, before, beforeEach, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { mockAccounts, users } = require('../test-support/accounts');
const { issueToken } = require('../config/auth');
const { apiLimiter, checkoutLimiter } = require('../middleware/rateLimiter');
const Order = require('../models/Order');
const Product = require('../models/Product');
const User = require('../models/User');

const id = 'abcd0123456789abcdef0123';
const item = { productId: id, variantId: 'first', quantity: 2 };
const address = {
  recipientName: '  Zoë  ', recipientPhone: '+91 98765 43210', street: ' 12, Park Lane ',
  city: ' Pune ', pincode: '411001',
};
const delivery = {
  method: 'delivery', timeSlot: 'morning_10_13', deliveryDate: '2099-06-12', shippingAddress: address,
};
const checkout = (overrides = {}) => ({ items: [item], fulfillment: delivery,
  deliveryQuote: { feePaise: 5000, itemsPaise: 115 * (overrides.items?.[0]?.quantity ?? 2) }, ...overrides });
let server, base, tokens, product, reads, writes, save, transaction, alerts, gateway;

before(async () => {
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  process.env.RAZORPAY_KEY_ID = 'fixture';
  process.env.RAZORPAY_KEY_SECRET = randomBytes(32).toString('hex');
  tokens = mockAccounts(mock);
  mock.method(require('../models/DeliverySettings'), 'findById', () => ({
    lean: async () => ({ zones: [{ enabled: true, pincodes: ['411001'], feePaise: 5000, minimumPaise: 0, freeFromPaise: null }] }),
  }));
  gateway = mock.method(require('../config/razorpay').orders, 'create', async () => ({}));
  alerts = mock.method(require('../services/notificationService'), 'dispatchOrderConfirmationAlerts', () => {});
  reads = mock.method(Product, 'findById', async () => product);
  writes = mock.method(Product, 'updateOne', async () => ({ modifiedCount: 1 }));
  transaction = mock.method(Order.db, 'transaction', async fn => fn({}));
  save = mock.method(Order.prototype, 'save', async function () { return this; });
  server = require('../app').listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port + '/api';
});
beforeEach(async () => {
  product = {
    _id: id, title: 'Cake', leadTimeHours: 6, isAvailable: true,
    variants: [
      { variantId: 'first', label: 'Mini', stock: 3, price: 1.15 },
      { variantId: 'second', label: 'Large', stock: 20, price: 3.35 },
    ],
  };
  for (const spy of [reads, writes, transaction, save, alerts, gateway]) spy.mock.resetCalls();
  for (const limiter of [apiLimiter, checkoutLimiter]) await limiter.resetKey('127.0.0.1');
});
after(() => { server?.close(); mock.restoreAll(); });

async function request(path, body, status, token = tokens.customer, method = body ? 'POST' : 'GET') {
  const res = await fetch(base + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  assert.equal(res.status, status, path + ' returned ' + res.status + ' ' + json.message);
  if (status >= 400) assert.equal(json.success, false);
  return json;
}
function noWrites() {
  for (const spy of [writes, transaction, save, alerts, gateway]) assert.equal(spy.mock.callCount(), 0);
}

test('delivery requires a complete address, a phone number and six PIN digits before stock checks', async () => {
  for (const value of [undefined, {}, { ...address, street: '  ' }, { ...address, recipientName: '' },
    { ...address, city: '\t' }, { ...address, pincode: '12345a' }, { ...address, pincode: '12345' },
    { ...address, recipientPhone: '0123' }, { ...address, recipientPhone: '98765abc10' }]) {
    await request('/orders', checkout({ fulfillment: { ...delivery, shippingAddress: value } }), 400);
  }
  assert.equal(reads.mock.callCount(), 0);
  noWrites();
});

test('duplicate lines cannot split a stock check, even with different ObjectId casing', async () => {
  await request('/orders', checkout({ items: [item, { ...item, productId: id.toUpperCase() }] }), 400);
  noWrites();
});

test('a hidden product or insufficient stock on the requested variant cannot be purchased', async () => {
  product.isAvailable = false;
  await request('/orders', checkout(), 404);
  product.isAvailable = true;
  product.variants[0].stock = 1;
  await request('/orders', checkout(), 400);
  noWrites();
});

test('checkout normalizes address text, uses integer paise, and scopes stock checks to one variant', async () => {
  const { data } = await request('/orders', checkout({ items: [{ ...item, quantity: 3 }] }), 201);
  assert.equal(data.pricing.itemsTotal, 3.45);
  assert.equal(data.pricing.totalAmount, 53.45);
  assert.deepEqual(data.fulfillment.shippingAddress, {
    ...address, recipientName: 'Zoë', street: '12, Park Lane', city: 'Pune',
  });
  const [filter, , options] = writes.mock.calls[0].arguments;
  assert.equal(filter.isAvailable, true);
  assert.equal(filter.variants.$elemMatch.variantId, 'first');
  assert.deepEqual(filter.variants.$elemMatch.stock, { $gte: 3 });
  assert.ok(options.session);
  assert.equal(save.mock.calls[0].arguments[0].session, options.session);
});

test('invalid totals fail before reserving stock, including zero-value online charges', async () => {
  for (const price of [0, -1, 1.001, Number.MAX_VALUE]) {
    product.variants[0].price = price;
    await request('/orders', checkout({
      paymentMethod: 'online_upi', fulfillment: { ...delivery, method: 'pickup' },
    }), 400);
  }
  noWrites();
});

test('slot starts enforce the longest lead time, independent of timestamp or host timezone', async t => {
  // Morning starts at 04:30 UTC, exactly six hours after this instant.
  let now = Date.parse('2099-06-11T22:30:00.000Z');
  t.mock.method(Date, 'now', () => now);
  const token = issueToken(users.customer, users.customer._id);
  await request('/orders', checkout(), 201, token);
  now++;
  await request('/orders', checkout({ fulfillment: { ...delivery, deliveryDate: '2099-06-12T16:00:00Z' } }), 400, token);
  await request('/orders', checkout({ fulfillment: { ...delivery, timeSlot: 'afternoon_14_17' } }), 201, token);
  const second = { ...product, _id: 'face0123456789abcdef0123', leadTimeHours: 16 };
  reads.mock.mockImplementationOnce(async () => product);
  reads.mock.mockImplementationOnce(async () => second, reads.mock.callCount() + 1);
  await request('/orders', checkout({ items: [item, { ...item, productId: second._id }],
    fulfillment: { ...delivery, timeSlot: 'evening_18_21' } }), 400, token);
  assert.equal(writes.mock.callCount(), 2);
  assert.equal(save.mock.callCount(), 2);
});

test('a stock write that crosses the lead-time deadline aborts before saving or notifying', async t => {
  let now = Date.parse('2099-06-11T22:30:00.000Z');
  t.mock.method(Date, 'now', () => now);
  const token = issueToken(users.customer, users.customer._id);
  writes.mock.mockImplementationOnce(async () => {
    now++;
    return { modifiedCount: 1 };
  });
  await request('/orders', checkout(), 400, token);
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(save.mock.callCount(), 0);
  assert.equal(alerts.mock.callCount(), 0);
});

test('invalid order filters and pagination are rejected before querying order history', async t => {
  const find = t.mock.method(Order, 'find', () => ({
    sort() { return this; }, populate() { return this; }, skip() { return this; },
    limit() { return this; }, lean: async () => [],
  }));
  t.mock.method(Order, 'countDocuments', async () => 0);
  for (const query of ['limit=-1', 'page=0', 'page=1.1', 'page=1a', 'limit=51', 'page=1&page=2',
    'limit=1&limit=2', 'page=9007199254740991']) {
    await request('/orders/my-orders?' + query, undefined, 400);
  }
  for (const query of ['date=2027-02-29', 'date=0', 'date=2027-02-01&date=2027-02-02',
    'status=typo', 'status=placed&status=delivered']) {
    await request('/orders?' + query, undefined, 400, tokens.owner);
  }
  assert.equal(find.mock.callCount(), 0);
  await request('/orders?status=placed&date=2028-02-29', undefined, 200, tokens.owner);
  assert.deepEqual(find.mock.calls[0].arguments[0], {
    orderStatus: 'placed', 'fulfillment.deliveryDate': {
      $gte: new Date('2028-02-28T18:30:00Z'), $lt: new Date('2028-02-29T18:30:00Z'),
    },
  });
});

test('invalid registration contacts and malformed login email fail before account lookup', async t => {
  const lookup = t.mock.method(User, 'findOne', () => ({ select: async () => null }));
  const input = { name: 'Customer', password: 'a long test password', email: 'buyer@example.test' };
  for (const email of ['invalid', 'a\x00b@example.test', 'a,b@example.com', 'a..b@example.com', 'test@bad..com']) {
    await request('/auth/register', { ...input, email }, 400);
    await request('/auth/login', { ...input, email }, 400);
  }
  await request('/auth/register', { ...input, phone: 'phone123' }, 400);
  assert.equal(lookup.mock.callCount(), 0);
});

test('invalid payment IDs, signatures and stored amounts never reach the gateway', async t => {
  const order = { customer: users.customer._id, orderStatus: 'placed', payment: { method: 'card', status: 'pending' },
    pricing: { totalAmount: 0.001 } };
  const lookup = t.mock.method(Order, 'findById', async () => order);
  const valid = { internalOrderId: id, razorpay_order_id: 'order_demo', razorpay_payment_id: 'pay_demo',
    razorpay_signature: 'a'.repeat(64) };
  for (const invalid of [{ razorpay_order_id: 'id' }, { razorpay_payment_id: 'pay_ ' }, { razorpay_signature: 'a' }]) {
    await request('/payments/verify', { ...valid, ...invalid }, 400);
  }
  assert.equal(lookup.mock.callCount(), 0);
  await request('/payments/create-order', { orderId: id }, 400);
  noWrites();
});
