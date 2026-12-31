// Only the loopback replica set, a random database, and simulated providers are used.
const assert = require('node:assert/strict');
const { testDatabase } = require('../test-support/database');
const { test } = require('node:test');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');

test('checkout retries belong to one buyer and one purchase, including concurrent requests', async t => {
  await testDatabase(t);
  Object.assign(process.env, {
    JWT_SECRET: randomUUID(), RAZORPAY_KEY_ID: 'fixture', RAZORPAY_KEY_SECRET: randomUUID(),
  });
  Object.assign(process.env, { EMAIL_USER: 'sender@example.test', EMAIL_PASS: 'fixture' });
  const { runBatch } = require('../services/jobWorker');
  await require('../models/Job').init();
  const User = require('../models/User');
  const Product = require('../models/Product');
  const Order = require('../models/Order');
  await Promise.all([User.init(), Product.init(), Order.init()]);
  const email = require('../services/emailService');
  for (const action of Object.keys(email)) t.mock.method(email, action, async () => true);
  const gateway = t.mock.method(require('../config/razorpay').orders, 'create',
    async options => ({ ...options, id: 'order_fixture' }));
  const server = require('../app').listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/api';

  const account = async name => {
    const user = await User.create({ name, email: name + '@example.test', password: randomUUID() });
    const session = await require('../models/Session').create({
      user: user._id, role: user.role, version: 0, refreshHash: randomUUID(),
      deadline: new Date(Date.now() + 60000), expiresAt: new Date(Date.now() + 60000),
    });
    return require('../config/auth').issueToken(user, session.id);
  };
  const buyer = await account('buyer');
  const other = await account('other');
  const cake = require('../data/catalog.json')[0];
  const product = await Product.create({ ...cake, variants: [
    { ...cake.variants[0], stock: 1 }, { ...cake.variants[1], stock: 5 },
  ] });
  const stock = async () => (await Product.findById(product.id)).variants.map(v => v.stock);
  const cart = {
    items: product.variants.map(({ variantId }) => ({ productId: product.id, variantId, quantity: 1 })),
    fulfillment: { method: 'pickup', timeSlot: 'morning_10_13', deliveryDate: '2099-06-15' },
    customizations: { cakeMessage: 'Happy birthday', greetingCardMessage: 'For you', dietaryNote: 'Nut allergy' },
  };
  const key = randomUUID();
  async function request(method, path, body, token = buyer, idempotencyKey) {
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const response = await fetch(base + path, { method, headers, body: JSON.stringify(body), redirect: 'error' });
    const text = await response.text();
    assert.doesNotMatch(text, /"checkout(Key|Fingerprint)":/);
    assert.ok(!text.includes(key));
    const result = JSON.parse(text);
    assert.equal(result.success, response.ok);
    if (path === '/orders' && response.ok) {
      assert.equal(response.headers.get('location'), '/api/orders/' + result.data._id);
    }
    return { status: response.status, data: result.data };
  }
  const place = (id = key, body = cart, token = buyer) => request('POST', '/orders', body, token, id);
  async function race(id) {
    const pair = await Promise.all([place(id), place(id)]);
    assert.deepEqual(pair.map(r => r.status).sort(), [200, 201]);
    assert.equal(pair[0].data._id, pair[1].data._id);
    return pair[0].data._id;
  }

  // Replay must work even if the first request reserved the last unit.
  const first = await race(key);
  assert.deepEqual(await stock(), [0, 4]);
  assert.equal(await Order.countDocuments(), 1);
  assert.equal((await place(key, { ...cart, customizations: { ...cart.customizations, dietaryNote: 'Eggless' } })).status, 409);
  await Product.updateOne({ _id: product.id }, { $set: { isAvailable: false, 'variants.0.price': 999 } });
  const replay = await place(key, {
    paymentMethod: 'cod',
    fulfillment: { ...cart.fulfillment, deliveryDate: '2099-06-15T00:00:00Z' },
    customizations: { ...cart.customizations, dietaryNote: ' Nut allergy ' },
    items: cart.items.toReversed().map(item => ({ ...item, productId: product.id.toUpperCase() })),
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.data._id, first);
  assert.equal(replay.data.items[0].price, product.variants[0].price);
  assert.deepEqual(replay.data.customizations, cart.customizations);

  assert.equal(email.sendCustomerOrderReceipt.mock.callCount(), 0);
  await runBatch();
  const cancel = () => request('PUT', '/orders/' + first + '/cancellation', {});
  assert.equal((await cancel()).status, 200);
  assert.equal((await cancel()).status, 400);
  const cancelled = await place();
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.orderStatus, 'cancelled');
  assert.deepEqual(await stock(), [1, 5]);
  await runBatch();
  assert.equal(email.sendCustomerOrderReceipt.mock.callCount(), 1);
  assert.equal(email.sendKitchenOrderAlert.mock.callCount(), 1);
  assert.equal(email.sendCancellationEmail.mock.callCount(), 1);

  // With spare stock a second purchase would succeed without a uniqueness guard.
  await Product.updateOne({ _id: product.id }, { $set: { isAvailable: true, 'variants.0.stock': 5 } });
  assert.equal((await place('bad key!')).status, 400);
  const independent = await place(key, cart, other);
  assert.equal(independent.status, 201);
  const fresh = await race(randomUUID());
  assert.equal(new Set([first, independent.data._id, fresh]).size, 3);
  assert.deepEqual(await stock(), [3, 3]);
  assert.equal((await request('GET', '/orders/my-orders')).data.length, 2);
  assert.equal((await request('GET', '/orders/' + fresh)).data._id, fresh);

  // Retrying an interrupted online checkout reuses the original payment order.
  const onlineKey = randomUUID();
  const online = () => place(onlineKey, { ...cart, paymentMethod: 'online_upi' });
  const start = id => request('POST', '/payments/create-order', { orderId: id });
  const pending = await online();
  assert.equal(pending.status, 201);
  assert.equal((await start(pending.data._id)).status, 200);
  const retry = await online();
  assert.equal(retry.status, 200);
  assert.equal(retry.data._id, pending.data._id);
  assert.equal((await start(retry.data._id)).data.razorpayOrderId, 'order_fixture');
  assert.equal(gateway.mock.callCount(), 1);
  assert.deepEqual(await stock(), [2, 2]);
  assert.equal(await Order.countDocuments(), 4);
  await runBatch();
  assert.equal(email.sendCustomerOrderReceipt.mock.callCount(), 3);

  // Different choices can also race before either request can find a winner.
  const shared = randomUUID();
  const evening = { ...cart, fulfillment: { ...cart.fulfillment, timeSlot: 'evening_18_21' } };
  const conflict = await Promise.all([place(shared), place(shared, evening)]);
  assert.deepEqual(conflict.map(r => r.status).sort(), [201, 409]);
  assert.equal(await Order.countDocuments(), 5);
  assert.deepEqual(await stock(), [1, 1]);
  await runBatch();
  assert.equal(email.sendCustomerOrderReceipt.mock.callCount(), 4);
});
