'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { testDatabase } = require('../test-support/database');

test('durable order events, worker recovery and scheduled checks', async t => {
  const uri = await testDatabase(t);
  Object.assign(process.env, {
    EMAIL_USER: 'sender@example.test', EMAIL_PASS: 'fixture', RAZORPAY_KEY_ID: 'fixture',
    RAZORPAY_KEY_SECRET: randomUUID(), RAZORPAY_WEBHOOK_SECRET: randomUUID(),
  });
  const Job = require('../models/Job');
  const User = require('../models/User');
  const Product = require('../models/Product');
  const Order = require('../models/Order');
  const api = require('../config/razorpay');
  const { runBatch, retry, resolve } = require('../services/jobWorker');
  const { createOrder, cancelOrder, updateOrderStatus } = require('../services/orderService');
  const mail = require('../services/emailService');
  for (const name of Object.keys(mail)) t.mock.method(mail, name, async () => true);
  const receipt = mail.sendCustomerOrderReceipt.mock;
  const ticket = mail.sendKitchenOrderAlert.mock;
  const notices = mail.sendOwnerNotice.mock;
  await Promise.all([Job.init(), User.init(), Product.init(), Order.init()]);
  const indexes = await Job.listIndexes();
  assert.ok(indexes.some(i => i.unique && i.key.event && i.key.order && i.key.action));
  assert.ok(indexes.some(i => i.key.finishedAt && i.expireAfterSeconds === 604800));
  const buyer = await User.create({ name: 'Buyer', email: 'buyer@example.test', password: randomUUID() });
  const customer = { id: buyer.id, role: 'customer' };
  const owner = { role: 'owner' };
  const cake = require('../data/catalog.json')[0];
  const product = await Product.create({ ...cake, variants: [{ ...cake.variants[0], stock: 4 }] });
  const stock = async () => (await Product.findById(product.id)).variants[0].stock;
  const checkout = {
    items: [{ productId: product.id, variantId: product.variants[0].variantId, quantity: 1 }],
    fulfillment: { method: 'pickup', timeSlot: 'morning_10_13', deliveryDate: '2099-06-15' },
    customizations: { dietaryNote: 'private-marker' },
  };
  const key = randomUUID();
  const place = async paymentMethod => (await createOrder(customer, { ...checkout, paymentMethod })).order;
  const minute = 60000;
  const run = now => runBatch({ clock: () => now });
  const job = (order, action) => Job.findOne({ order: order._id, action }).lean();
  const command = (...args) => spawnSync(process.execPath, ['--require', require.resolve('../test-support/cli.cjs'),
    require.resolve('../maintenance/jobs'), ...args], {
    env: { MONGODB_URI: uri, NODE_ENV: 'test', JWT_SECRET: randomUUID() }, encoding: 'utf8', timeout: 15000,
  });

  await t.test('a failed outbox write rolls back reservation and order together', async sub => {
    sub.mock.method(Job, 'insertMany', async () => { throw new Error('simulated failure'); });
    await assert.rejects(place('cod'), /simulated/);
    assert.equal(await stock(), 4);
    assert.equal(await Order.countDocuments(), 0);
    assert.equal(await Job.countDocuments(), 0);
  });

  await t.test('replay and concurrent polls produce one ticket, retry only the rejected buyer mail', async () => {
    const { order } = await createOrder(customer, checkout, key);
    assert.ok((await createOrder(customer, checkout, key)).replayed);
    const rows = await Job.find({ order: order.id }).lean();
    assert.deepEqual(rows.map(j => j.action).sort(), ['receipt', 'reminder', 'stock', 'ticket']);
    assert.doesNotMatch(JSON.stringify(rows), /private-marker|@example.test/);
    assert.equal(receipt.callCount(), 0);
    receipt.mockImplementationOnce(async () => false);
    const now = Date.now() + 1000;
    assert.equal((await Promise.all([run(now), run(now)])).reduce((a,b) => a+b), 3);
    assert.equal(receipt.callCount(), 1);
    assert.equal(ticket.callCount(), 1);
    assert.equal(notices.calls[0].arguments[1], 'stock');
    const due = +(await job(order, 'receipt')).dueAt;
    assert.ok(due >= now + minute && due < now + 1.25 * minute);
    assert.equal(await run(due - 1), 0);
    assert.equal(await run(due), 1);
    assert.equal(receipt.callCount(), 2);
    assert.equal(ticket.callCount(), 1);
    assert.equal((await job(order, 'receipt')).state, 'done');
    const reminder = (await job(order, 'reminder')).dueAt;
    assert.equal(reminder.toISOString(), '2099-06-14T04:30:00.000Z');
    assert.equal(await run(+reminder - 1), 0);
    assert.equal(await run(+reminder), 1);
    assert.equal(notices.calls.at(-1).arguments[1], 'reminder');
    assert.equal(await run(+reminder), 0);
  });

  await t.test('cancellation suppresses stale work and failed publication rolls back restock', async sub => {
    const order = await place('cod');
    await updateOrderStatus(order.id, owner, { orderStatus: 'confirmed' });
    const before = await stock();
    const failure = sub.mock.method(Job, 'insertMany', async () => { throw new Error('simulated'); });
    await assert.rejects(cancelOrder(order.id, customer), /simulated/);
    failure.mock.restore();
    assert.equal(await stock(), before);
    assert.equal((await Order.findById(order.id)).orderStatus, 'confirmed');
    await cancelOrder(order.id, customer);
    await run(Date.parse('2099-06-14T05:00:00Z'));
    for (const action of ['status', 'receipt', 'ticket', 'reminder', 'stock']) {
      assert.equal((await job(order, action)).state, 'skipped');
    }
    assert.equal(mail.sendCancellationEmail.mock.callCount(), 1);
    assert.equal(await stock(), before + 1);
  });

  await t.test('bounded retries, uncertain submissions and manual recovery are distinct', async () => {
    const order = await place('cod');
    ticket.mockImplementation(async () => false);
    receipt.mockImplementationOnce(async () => { throw Object.assign(new Error('private-marker'), { uncertain: true }); });
    let now = Date.now() + 1000;
    for (const delay of [0, 2, 3, 5, 10]) await run(now += delay * minute);
    const held = await job(order, 'receipt');
    assert.equal(held.reason, 'DELIVERY_UNKNOWN');
    assert.equal(held.attempts, 1);
    await assert.rejects(retry(String(held._id)));
    assert.equal(held.history[0].code, 'DELIVERY_UNKNOWN');
    const exhausted = await job(order, 'ticket');
    assert.equal(exhausted.reason, 'RETRIES_EXHAUSTED');
    assert.equal(exhausted.attempts, 5);
    ticket.mockImplementation(async () => true);
    const status = command('status');
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /RETRIES_EXHAUSTED/);
    assert.doesNotMatch(status.stdout + status.stderr, /private-marker|@example.test|mongodb:/);
    assert.equal(command('retry', String(exhausted._id)).status, 0);
    await assert.rejects(retry(String(exhausted._id)));
    await run(now);
    assert.equal((await job(order, 'ticket')).state, 'done');
    assert.equal((await job(order, 'receipt')).state, 'failed');
    assert.equal(command('once').status, 0);
    await resolve(String(held._id));
    assert.equal((await job(order, 'receipt')).state, 'resolved');
    await assert.rejects(retry(String(held._id), true));
    await cancelOrder(order.id, customer);
    await run(now);
  });

  await t.test('recovery of pending payments validates the exact purchase and syncs refunds', async sub => {
    const order = await place('card');
    const gatewayId = 'order_fixture';
    const payment = { order_id: gatewayId, id: 'pay_fixture', amount: Math.round(order.pricing.totalAmount * 100),
      currency: 'INR', captured: true, status: 'captured', amount_refunded: 0 };
    await Order.updateOne({ _id: order.id }, { $set: { 'payment.razorpayOrderId': gatewayId } });
    const now = Date.now() + 1000;
    const list = sub.mock.method(api.orders, 'fetchPayments', async () => ({ items: [payment] }));
    const fetch = sub.mock.method(api.payments, 'fetch', async () => ({ ...payment, order_id: 'order_other' }));
    assert.equal(await run(now + 9 * minute), 0);
    await run(now + 10 * minute);
    assert.equal((await Order.findById(order.id)).payment.status, 'pending');
    assert.equal(list.mock.calls[0].arguments[0], gatewayId);
    fetch.mock.mockImplementation(async () => ({ ...payment }));
    const before = receipt.callCount();
    await run(now + 12 * minute);
    assert.equal((await Order.findById(order.id)).payment.status, 'paid');
    assert.equal(receipt.callCount(), before + 1);
    await cancelOrder(order.id, customer);
    const restored = await stock();
    const partial = Math.floor(payment.amount / 2);
    const first = { id: 'rfnd_one', payment_id: payment.id, status: 'processed', amount: partial, currency: 'INR' };
    const refunds = [first];
    sub.mock.method(api.payments, 'fetchMultipleRefund', async () => ({ items: refunds }));
    payment.amount_refunded = partial;
    await run(now + 16 * minute);
    assert.equal((await Order.findById(order.id)).payment.refundedPaise, partial);
    payment.amount_refunded = payment.amount;
    payment.status = 'refunded';
    refunds.push({ ...first, id: 'rfnd_two', amount: payment.amount - partial });
    await run(now + 31 * minute);
    const updated = await Order.findById(order.id);
    assert.equal(updated.payment.status, 'refunded');
    assert.equal(updated.orderStatus, 'cancelled');
    assert.equal(await stock(), restored);
    assert.equal(receipt.callCount(), before + 1);
  });

  await t.test('expired claims recover safe reads and hold ambiguous sends, without auto-cancelling', async () => {
    const order = await place('online_upi');
    const now = Date.now() + 20 * minute;
    await Job.updateMany({ order: order.id }, { $set: { state: 'running', lease: randomUUID(), attempts: 1 } });
    const before = await stock();
    await run(now);
    assert.equal((await job(order, 'capture')).state, 'queued');
    const expired = await job(order, 'review');
    assert.equal(expired.reason, 'LEASE_EXPIRED');
    await assert.rejects(retry(String(expired._id)));
    const attempts = await Promise.allSettled([retry(String(expired._id), true), retry(String(expired._id), true)]);
    assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
    await run(now);
    assert.equal(notices.calls.at(-1).arguments[1], 'review');
    assert.equal((await Order.findById(order.id)).orderStatus, 'placed');
    assert.equal(await stock(), before);
  });
});
