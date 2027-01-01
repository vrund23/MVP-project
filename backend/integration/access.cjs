// Run with AUTH_TEST_PORT set to a disposable local MongoDB replica set port.
// Only a randomly named database on loopback is used. Never read MONGODB_URI.
const assert = require('node:assert/strict');
const { testDatabase } = require('../test-support/database');
const { test } = require('node:test');
const { once } = require('node:events');
const { randomBytes, createHmac } = require('node:crypto');
const secret = () => randomBytes(32).toString('hex');

test('authorization and atomic order changes with local MongoDB', async t => {
  await testDatabase(t);
  process.env.MFA_ENCRYPTION_KEY = secret();
  Object.assign(process.env, {
    JWT_SECRET: secret(), OWNER_REGISTER_SECRET: secret(),
    RAZORPAY_KEY_ID: 'fixture', RAZORPAY_KEY_SECRET: secret(),
  });
  Object.assign(process.env, { EMAIL_USER: 'sender@example.test', EMAIL_PASS: 'fixture' });
  const { runBatch } = require('../services/jobWorker');
  await require('../models/Job').init();
  const User = require('../models/User');
  const Product = require('../models/Product');
  const Order = require('../models/Order');
  const emails = require('../services/emailService');
  for (const action of Object.keys(emails)) t.mock.method(emails, action, async () => true);
  const receipts = () => require('../models/Job').countDocuments({ action: 'receipt' });
  const gateway = t.mock.method(require('../config/razorpay').orders, 'create', async options =>
    ({ ...options, id: 'order_' + randomBytes(8).toString('hex') }));
  await Promise.all([User.init(), Product.init(), Order.init()]);
  const server = require('../app').listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/api';
  async function request(path, token, body, expected = 200, method = body ? 'POST' : 'GET') {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const res = await fetch(base + path, { method, headers, body: JSON.stringify(body) });
    const result = await res.json();
    if (expected) assert.equal(res.status, expected, path + ' returned ' + res.status + ' ' + result.message);
    return { ...result, status: res.status };
  }

  const password = secret();
  const register = (name, owner = false) => request('/auth/register', null, {
    name, email: name + '@example.test', password,
    ...(owner && { role: 'owner', ownerPasscode: process.env.OWNER_REGISTER_SECRET }),
  }, null);
  const owners = await Promise.all([register('first', true), register('second', true)]);
  assert.deepEqual(owners.map(r => r.status).sort(), [201, 409]);
  const owner = await require('../test-support/enroll')(base, owners.find(r => r.status === 201));
  const buyer = await register('buyer');
  const other = await register('other');
  assert.equal(buyer.status, 201);
  assert.equal(other.status, 201);
  assert.equal(await User.countDocuments({ role: 'owner' }), 1);
  const stored = await User.findById(buyer.user.id).select('+password');
  assert.notEqual(stored.password, password);
  const login = { email: ' BUYER@example.test ', password };
  await request('/auth/login', null, { ...login, password: secret() }, 401);
  const signedIn = await request('/auth/login', null, login);
  assert.equal(signedIn.user.id, buyer.user.id);
  assert.equal(signedIn.user.password, undefined);
  await request('/orders', buyer.token, undefined, 403);
  await request('/orders', owner.token);
  const summary = '/orders/jobs/summary';
  await request(summary, buyer.token, undefined, 403);
  const jobs = require('../models/Job');
  const failed = await jobs.create({ order: buyer.user.id, event: 'fixture', action: 'receipt',
    state: 'failed', reason: 'private-marker', dueAt: new Date() });
  assert.deepEqual((await request(summary, owner.token)).data, { failed: 1 });
  await failed.deleteOne();
  assert.deepEqual((await request(summary, owner.token)).data, { failed: 0 });

  const product = await Product.create({
    ...require('../data/catalog.json')[0], subcategory: 'Dark + Milk (Gift)',
  });
  const catalog = query => request('/products?subcategory=' + encodeURIComponent(query));
  assert.deepEqual((await catalog('dark + milk (gift)')).data.map(item => item._id), [product.id]);
  assert.equal((await catalog('Dark')).data.length, 0);
  assert.equal((await catalog('.*')).data.length, 0);
  const variant = product.variants[0];
  const readStock = async () => (await Product.findById(product._id)).variants[0].stock;
  const place = async (paymentMethod, method = 'pickup') => (await request('/orders', buyer.token, {
    items: [{ productId: product.id, variantId: variant.variantId, quantity: 1 }], paymentMethod,
    deliveryQuote: method === 'delivery' ? { itemsPaise: Math.round(variant.price * 100), feePaise: 5000 } : undefined,
    fulfillment: {
      method, timeSlot: 'morning_10_13', deliveryDate: '2099-06-15',
      shippingAddress: method === 'delivery' ? {
        recipientName: 'Buyer', recipientPhone: '0123456789', street: 'Test Lane', city: 'Pune', pincode: '411001',
      } : undefined,
    },
  }, 201)).data._id;
  const a = await place('card');
  const b = await place('online_upi');
  const status = (id, update, expected = 200) =>
    request('/orders/' + id + '/status', owner.token, update, expected, 'PUT');
  const cancel = (id, who, expected) =>
    request('/orders/' + id + '/cancel', who.token, {}, expected, 'PUT');
  const begin = (id, who, expected) =>
    request('/payments/create-order', who.token, { orderId: id }, expected);
  const verify = (data, who, expected) => request('/payments/verify', who.token, data, expected);
  await request('/orders/' + a, other.token, undefined, 403);
  await cancel(a, other, 403);
  await begin(a, other, 403);
  assert.equal(gateway.mock.callCount(), 0);
  await status(a, { paymentStatus: 'paid' }, 403);
  await status(a, { orderStatus: 'confirmed' }, 409);
  const { razorpayOrderId: gatewayId, amount } = (await begin(a, buyer)).data;
  let captured = false;
  const lookup = t.mock.method(require('../config/razorpay').payments, 'fetch', async id => ({
    id, order_id: gatewayId, amount, currency: 'INR', amount_refunded: 0,
    status: captured ? 'captured' : 'authorized', captured,
  }));
  assert.equal((await begin(a, buyer)).data.razorpayOrderId, gatewayId);
  assert.equal(gateway.mock.callCount(), 1);
  await begin(b, buyer);
  const payment = {
    internalOrderId: a, razorpay_order_id: gatewayId, razorpay_payment_id: 'pay_test',
    razorpay_signature: createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(gatewayId + '|pay_test').digest('hex'),
  };
  await verify(payment, other, 403);
  await verify({ ...payment, internalOrderId: b }, buyer, 400);
  await verify({ ...payment, razorpay_signature: '0'.repeat(64) }, buyer, 400);
  assert.equal(lookup.mock.callCount(), 0);
  await verify(payment, buyer, 409);
  assert.equal(await receipts(), 0);
  captured = true;
  assert.equal((await Order.findById(a)).payment.status, 'pending');
  assert.equal((await Order.findById(b)).payment.status, 'pending');
  const [paid, concurrent] = await Promise.all([verify(payment, buyer), verify(payment, buyer)]);
  assert.equal(concurrent.data.payment.transactionId, 'pay_test');
  assert.equal(paid.data.payment.method, 'card');
  assert.equal(paid.data.payment.status, 'paid');
  const lookups = lookup.mock.callCount();
  await verify(payment, buyer);
  assert.equal(lookup.mock.callCount(), lookups);
  assert.equal(await receipts(), 1);

  await status(a, { orderStatus: 'cancelled' }, 400);
  await status(a, { orderStatus: 'in_kitchen' });
  await runBatch();
  await cancel(a, owner, 400);
  await status(a, { orderStatus: 'confirmed' }, 400);
  await status(a, { orderStatus: 'out_for_delivery' }, 400);
  await status(a, { orderStatus: 'ready_for_pickup' });
  await runBatch();
  await cancel(a, buyer, 400);
  await status(a, { orderStatus: 'delivered' });
  await runBatch();
  const statusEmails = emails.sendStatusUpdateEmail.mock;
  const cancellationEmails = emails.sendCancellationEmail.mock;
  assert.deepEqual(statusEmails.calls.map(call => call.arguments[1].orderStatus),
    ['in_kitchen', 'ready_for_pickup', 'delivered']);
  assert.ok(statusEmails.calls.every(call => call.arguments[0] === buyer.user.email));
  assert.equal(cancellationEmails.callCount(), 0);
  const before = await readStock();
  const results = await Promise.all([cancel(b, owner, null), cancel(b, buyer, null)]);
  assert.equal(results.filter(r => r.status === 200).length, 1);
  assert.ok(results.every(r => [200, 400, 409].includes(r.status)));
  await cancel(b, owner, 400);
  assert.equal(await readStock(), before + 1);
  await runBatch();
  assert.equal(cancellationEmails.callCount(), 1);
  assert.equal(cancellationEmails.calls[0].arguments[0], buyer.user.email);
  assert.equal(cancellationEmails.calls[0].arguments[1].orderStatus, 'cancelled');
  // Start the separate COD scenarios with a fresh checkout quota.
  await require('../middleware/rateLimiter').checkoutLimiter.resetKey('127.0.0.1');
  await request('/delivery/zones', owner.token, { revision: 0, zones: [{
    name: 'Local', pincodes: ['411001'], enabled: true, feePaise: 5000, minimumPaise: 0, freeFromPaise: null,
  }] }, 200, 'PUT');
  const cod = await place('cod', 'delivery');
  await begin(cod, buyer, 409);
  const confirmed = await status(cod, { orderStatus: 'confirmed' });
  assert.equal(confirmed.data.customer.email, buyer.user.email);
  assert.equal(confirmed.data.customer.role, undefined);
  assert.equal(confirmed.data.customer.password, undefined);
  const paymentEdit = await status(cod, { paymentStatus: 'paid' });
  assert.equal(paymentEdit.data.payment.status, 'paid');
  await runBatch();
  assert.equal(statusEmails.callCount(), 4, 'a payment edit must not repeat a kitchen update');
  assert.equal(statusEmails.calls.at(-1).arguments[1].orderStatus, 'confirmed');
  await status(cod, { orderStatus: 'in_kitchen' });
  await status(cod, { orderStatus: 'out_for_delivery' });
  await status(cod, { orderStatus: 'delivered', paymentStatus: 'paid' });

  const incomplete = await place('cod');
  const broken = await Order.findById(incomplete);
  broken.items.push({ ...broken.items[0].toObject(), variantId: 'missing' });
  await broken.save();
  const previousStock = await readStock();
  await cancel(incomplete, owner, 500);
  assert.equal(await readStock(), previousStock);
  assert.equal((await Order.findById(incomplete)).orderStatus, 'placed');
  await runBatch();
  assert.equal(cancellationEmails.callCount(), 1, 'a rolled back cancellation must not send a notice');
  // Test edits between pricing and the first write. The other variant still has
  // stock, so checking two independent array paths would be insufficient.
  const [first, second] = product.variants;
  const cart = {
    items: [first, second].map(v => ({ productId: product.id, variantId: v.variantId, quantity: 1 })),
    fulfillment: { method: 'pickup', timeSlot: 'morning_10_13', deliveryDate: '2099-06-15' },
  };
  const orderCount = await Order.countDocuments();
  const notices = await receipts();
  const transaction = Order.db.transaction.bind(Order.db);
  // A same-priced size change also invalidates the order snapshot. No earlier
  // deduction or receipt may survive a conflict on the second line.
  for (const change of [{ 'variants.1.weight': 'Changed size' }, { 'variants.1.stock': 0 }]) {
    const edit = t.mock.method(Order.db, 'transaction', async callback => {
      await Product.updateOne({ _id: product._id }, { $set: change });
      return transaction(callback);
    });
    await request('/orders', buyer.token, cart, 409);
    assert.equal(edit.mock.callCount(), 1);
    edit.mock.restore();
    assert.equal(await readStock(), previousStock);
    assert.equal(await Order.countDocuments(), orderCount);
    assert.equal(await receipts(), notices);
  }
  assert.equal((await Product.findById(product.id)).variants[1].stock, 0);

  // Race two carts for the last unit. Only one may complete and send a receipt.
  await Product.updateOne({ _id: product._id }, { $set: { 'variants.1.stock': 1 } });
  const attempts = await Promise.all([buyer, other].map(user => request('/orders', user.token, cart, null)));
  assert.equal(attempts.filter(r => r.status === 201).length, 1);
  assert.ok(attempts.every(r => [201, 400, 409].includes(r.status)));
  assert.equal(await readStock(), previousStock - 1);
  assert.equal((await Product.findById(product.id)).variants[1].stock, 0);
  assert.equal(await Order.countDocuments(), orderCount + 1);
  assert.equal(await receipts(), notices + 1);

  await User.updateOne({ _id: owner.user.id }, { role: 'customer' });
  await request('/orders', owner.token, undefined, 401);
  await User.deleteOne({ _id: buyer.user.id });
  await request('/auth/me', buyer.token, undefined, 401);
});
