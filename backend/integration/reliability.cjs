'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { testDatabase } = require('../test-support/database');

test('gateway claims, recovery and independent worker failures', async t => {
  await testDatabase(t);
  Object.assign(process.env, {
    RAZORPAY_KEY_ID: 'fixture', RAZORPAY_KEY_SECRET: randomUUID(), RAZORPAY_WEBHOOK_SECRET: randomUUID(),
    EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 'fixture',
    EMAIL_FROM: 'buyer@example.test', KITCHEN_NOTIFICATION_EMAIL: 'kitchen@example.test',
  });
  const Job = require('../models/Job');
  const Order = require('../models/Order');
  const User = require('../models/User');
  const Product = require('../models/Product');
  await Promise.all([Job.init(), Order.init(), User.init(), Product.init()]);
  const api = require('../config/razorpay');
  const payments = require('../services/paymentService');
  const { createOrder, cancelOrder } = require('../services/orderService');
  const { runBatch } = require('../services/jobWorker');
  const circuits = require('../services/reliability');
  const buyer = await User.create({ name: 'Buyer', email: 'buyer@example.test', password: randomUUID() });
  const actor = { role: 'customer', id: buyer.id };
  const cake = require('../data/catalog.json')[0];
  const product = await Product.create({ ...cake, variants: [{ ...cake.variants[0], stock: 30 }] });
  const stock = async () => (await Product.findById(product.id)).variants[0].stock;
  const place = async (paymentMethod = 'card', key = randomUUID()) => (await createOrder(actor, {
    items: [{ productId: product.id, variantId: product.variants[0].variantId, quantity: 1 }],
    fulfillment: { method: 'pickup', timeSlot: 'morning_10_13', deliveryDate: '2099-06-15' },
    paymentMethod,
  }, key)).order;
  const start = order => payments.createRazorpayOrder(actor, order.id);
  const expire = order => Order.updateOne({ _id: order.id }, { $set: { 'gatewayAttempt.until': new Date(0) } });
  const create = t.mock.method(api.orders, 'create', async () => { throw new Error('fixture outage'); });
  const lookups = t.mock.method(api.orders, 'all', async () => ({ items: [] }));
  const send = t.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'fixture' }));

  await t.test('parallel callers cannot issue two gateway orders, and retries reuse the winner', async () => {
    const order = await place();
    const gate = Promise.withResolvers();
    const entered = Promise.withResolvers();
    create.mock.mockImplementationOnce(async options => {
      entered.resolve();
      await gate.promise;
      return { ...options, id: 'order_single' };
    });
    const pending = start(order);
    await entered.promise;
    assert.equal((await Order.findById(order.id).lean()).gatewayAttempt, undefined);
    await assert.rejects(start(order), { status: 409 });
    gate.resolve();
    const response = await pending;
    assert.deepEqual(await start(order), response);
    assert.equal(create.mock.callCount(), 1);
    assert.equal(lookups.mock.callCount(), 0);
  });

  await t.test('lost acknowledgement permits only an exact receipt lookup even after expiry', async () => {
    const order = await place();
    await assert.rejects(start(order), { status: 502 });
    await assert.rejects(start(order), { status: 409 });
    const original = create.mock.calls.at(-1).arguments[0];
    const saved = { ...original, id: 'order_recovered' };
    for (const rows of [[], [saved, saved], [{ ...saved, notes: {} }], [{ ...saved, amount: 1 }]]) {
      await expire(order);
      lookups.mock.mockImplementationOnce(async () => ({ items: rows }));
      await assert.rejects(start(order));
      assert.equal((await Order.findById(order.id)).payment.razorpayOrderId, undefined);
    }
    await expire(order);
    lookups.mock.mockImplementationOnce(async () => ({ items: [saved] }));
    assert.equal((await start(order)).razorpayOrderId, saved.id);
    assert.equal(create.mock.callCount(), 2);
    assert.equal(lookups.mock.calls.at(-1).arguments[0].receipt, original.receipt);
  });

  await t.test('a scheduled lookup can bind a lost gateway response and verify capture', async sub => {
    const order = await place();
    await assert.rejects(start(order), { status: 502 });
    const original = create.mock.calls.at(-1).arguments[0];
    await expire(order);
    lookups.mock.mockImplementationOnce(async () => ({ items: [{ ...original, id: 'order_job' }] }));
    const remote = { id: 'pay_job', order_id: 'order_job', amount: original.amount,
      currency: 'INR', captured: true, status: 'captured', amount_refunded: 0 };
    sub.mock.method(api.orders, 'fetchPayments', async () => ({ items: [remote] }));
    sub.mock.method(api.payments, 'fetch', async () => remote);
    await Job.updateOne({ order: order.id, action: 'capture' }, { $set: { dueAt: new Date(0) } });
    await runBatch({ limit: 1 });
    const updated = await Order.findById(order.id);
    assert.equal(updated.payment.status, 'paid');
    assert.equal(updated.orderStatus, 'confirmed');
    assert.equal(await Job.countDocuments({ order: order.id, action: 'receipt' }), 1);
    await runBatch();
    assert.equal(send.mock.callCount(), 2);
  });

  await t.test('cancellation during creation fences the late result and restores inventory once', async () => {
    circuits.checkout.reset();
    const before = await stock();
    const order = await place();
    create.mock.mockImplementationOnce(async options => {
      await cancelOrder(order.id, actor);
      return { ...options, id: 'order_cancelled' };
    });
    await assert.rejects(start(order), { status: 409 });
    await assert.rejects(start(order), { status: 409 });
    assert.equal(await stock(), before);
    assert.equal((await Order.findById(order.id)).payment.razorpayOrderId, undefined);
    await runBatch();
  });

  await t.test('gateway outage blocks fresh online reservations while COD and keyed replay still work', async () => {
    const key = randomUUID();
    const order = await place('card', key);
    create.mock.mockImplementationOnce(async () => { throw { statusCode: 429, retryAfter: '90' }; });
    await assert.rejects(start(order), { retryMs: 90000 });
    const before = await stock();
    await assert.rejects(place(), { status: 503 });
    assert.equal(String((await place('card', key))._id), order.id);
    assert.equal(await stock(), before);
    const cod = await place('cod');
    assert.equal(await stock(), before - 1);
    assert.equal(cod.payment.method, 'cod');
    circuits.checkout.reset();
    create.mock.mockImplementationOnce(async options => ({ ...options, id: 'order_retry' }));
    assert.equal((await start(order)).razorpayOrderId, 'order_retry');
    await runBatch();
  });

  await t.test('mail throttling preserves attempts and permanent or uncertain failures need review', async () => {
    const order = await place('cod');
    const now = Date.now() + 250;
    send.mock.mockImplementationOnce(async () => new Response(null, {
      status: 429, headers: { 'retry-after': '180' },
    }));
    await runBatch({ clock: () => now });
    const jobs = await Job.find({ order: order.id, action: { $in: ['ticket', 'receipt'] } }).sort({ attempts: -1 });
    assert.equal(jobs[0].attempts, 1);
    assert.equal(jobs[1].attempts, 0);
    for (const job of jobs) assert.ok(+job.dueAt >= now + 175000 && job.state === 'queued');
    circuits.mail.reset();
    send.mock.mockImplementationOnce(async () => new Response(null, { status: 400 }));
    send.mock.mockImplementationOnce(async () => { throw new Error('private-marker'); }, send.mock.callCount() + 1);
    await runBatch({ clock: () => now + 210000 });
    const failed = await Job.find({ order: order.id, state: 'failed' }).lean();
    assert.deepEqual(failed.map(job => job.reason).sort(), ['DELIVERY_UNKNOWN', 'PROVIDER_REJECTED']);
    assert.doesNotMatch(JSON.stringify(failed), /private-marker|@example.test/);
  });

  await t.test('an expired worker cannot submit or acknowledge mail after another lease takes over', async sub => {
    const order = await place('cod');
    const before = send.mock.callCount();
    const original = Job.updateOne.bind(Job);
    const replace = sub.mock.method(Job, 'updateOne', async (filter, update) => {
      if (update.$set.dueAt && !update.$set.state) {
        replace.mock.restore();
        await original({ _id: filter._id }, { $set: { lease: 'replacement' } });
      }
      return original(filter, update);
    });
    await runBatch({ limit: 1 });
    assert.equal(send.mock.callCount(), before);
    assert.equal(await Job.countDocuments({ order: order.id, lease: 'replacement', state: 'running' }), 1);
  });
});
