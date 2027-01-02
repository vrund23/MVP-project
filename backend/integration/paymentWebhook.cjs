'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, createHmac } = require('node:crypto');
const { once } = require('node:events');
const { spec, checkBody, checkResponse } = require('../quality/contract.cjs');
const webhook = spec.paths['/payments/webhook'].post;
const { testDatabase } = require('../test-support/database');

test('signed Razorpay reconciliation on a disposable replica set', async t => {
  await testDatabase(t);
  const key = () => randomBytes(32).toString('hex');
  const secret = key();
  Object.assign(process.env, { RAZORPAY_KEY_ID: 'fixture', RAZORPAY_KEY_SECRET: key(), JWT_SECRET: key() });
  const Order = require('../models/Order');
  await Order.init();
  const alerts = t.mock.method(require('../services/notificationService'), 'dispatchOrderConfirmationAlerts', () => {});
  const gateway = require('../config/razorpay').payments;
  const payment = { id: 'pay_one', order_id: 'order_one', currency: 'INR', amount: 115,
    amount_refunded: 0, status: 'captured', captured: true };
  const fetchPayment = t.mock.method(gateway, 'fetch', async () => ({ ...payment }));
  const refunds = [];
  t.mock.method(gateway, 'fetchMultipleRefund', async id => {
    assert.equal(id, payment.id);
    return { items: refunds };
  });
  const customer = new (require('mongoose').Types.ObjectId)();
  async function seed(orderStatus) {
    const { insertedId } = await Order.collection.insertOne({
      customer, orderStatus, pricing: { totalAmount: payment.amount / 100 },
      payment: { method: 'card', razorpayOrderId: payment.order_id, status: 'pending' },
    });
    return insertedId;
  }
  const id = await seed('placed');
  const server = require('../app').listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/api/payments/webhook';
  const sign = (value, key = secret) => createHmac('sha256', key).update(value).digest('hex');
  const capture = () => JSON.stringify({ event: 'payment.captured', payload: {
    payment: { entity: { id: payment.id } },
  } }, null, 2);
  const processed = id => JSON.stringify({ event: 'refund.processed', payload: {
    refund: { entity: { id, payment_id: payment.id } },
  } });
  async function send(body, status = 200, signature = sign(body), type = 'application/json') {
    const res = await fetch(url, { method: 'POST', body,
      headers: { 'Content-Type': type, 'X-Razorpay-Signature': signature } });
    assert.equal(res.status, status);
    const data = await res.json();
    checkResponse(webhook, status, data);
    if (status === 200) checkBody(webhook, JSON.parse(body));
    assert.equal(data.success, status === 200);
    assert.ok(!JSON.stringify(data).includes('pay_one'));
  }

  await t.test('only the exact signed request can reach the provider', async () => {
    await send(capture(), 503);
    process.env.RAZORPAY_WEBHOOK_SECRET = secret;
    await send(capture(), 400, '');
    await send(capture(), 400, sign(capture(), process.env.RAZORPAY_KEY_SECRET));
    await send(capture() + ' ', 400, sign(capture()));
    await send('{', 400);
    await send('x'.repeat(10241), 413);
    await send(capture(), 415, sign(capture()), 'text/plain');
    await send('{"event":"payment.captured"}', 400);
    await send('{"event":"payment.authorized"}');
    assert.equal(fetchPayment.mock.callCount(), 0);
    assert.equal((await fetch(url)).status, 405);
  });

  await t.test('a signed event cannot override currency, total or capture status', async () => {
    payment.currency = 'USD';
    await send(capture(), 502);
    payment.currency = 'INR';
    payment.amount++;
    await send(capture(), 502);
    payment.amount--;
    payment.status = 'authorized';
    await send(capture(), 503);
    payment.status = 'captured';
    assert.equal((await Order.findById(id)).payment.status, 'pending');
    assert.equal(alerts.mock.callCount(), 0);
  });

  await t.test('lost browser callback, concurrent delivery and subsequent browser retry confirm once', async () => {
    await Promise.all([send(capture()), send(capture())]);
    const order = await Order.findById(id);
    assert.equal(order.orderStatus, 'confirmed');
    assert.equal(order.payment.transactionId, payment.id);
    const retry = await require('../services/paymentService').verifyPayment({ id: String(customer) }, {
      internalOrderId: String(id), razorpay_payment_id: payment.id, razorpay_order_id: payment.order_id,
      razorpay_signature: sign(payment.order_id + '|' + payment.id, process.env.RAZORPAY_KEY_SECRET),
    });
    assert.equal(retry.alreadyVerified, true);
    assert.equal(alerts.mock.callCount(), 1);
  });

  await t.test('processed refunds reconcile cumulatively without duplicating or reversing a refund', async () => {
    const first = { id: 'rfnd_first', payment_id: payment.id, status: 'pending', currency: 'INR', amount: 15 };
    payment.amount_refunded = 15;
    refunds.push(first);
    await send(processed(first.id), 503);
    assert.equal((await Order.findById(id)).payment.refundedPaise, 0);
    first.status = 'processed';
    await send(processed(first.id));
    await send(processed(first.id));
    const partial = await Order.findById(id);
    assert.equal(partial.payment.refundedPaise, 15);
    assert.equal(partial.payment.status, 'paid');
    payment.amount_refunded = 115;
    payment.status = 'refunded';
    refunds.push({ ...first, id: 'rfnd_second', amount: 100 });
    await send(processed('rfnd_second'));
    await send(processed(first.id));
    await send(capture());
    const final = await Order.findById(id);
    assert.equal(final.payment.refundedPaise, 115);
    assert.equal(final.payment.status, 'refunded');
    assert.equal(final.orderStatus, 'confirmed');
    assert.equal(alerts.mock.callCount(), 1);
  });

  await t.test('a late capture records the refund due without reopening a cancellation', async () => {
    Object.assign(payment, { id: 'pay_two', order_id: 'order_two', amount_refunded: 0, status: 'captured' });
    const cancelled = await seed('cancelled');
    await send(capture());
    await send(capture());
    const after = await Order.findById(cancelled);
    assert.equal(after.payment.status, 'paid');
    assert.equal(after.payment.transactionId, payment.id);
    assert.equal(after.orderStatus, 'cancelled');
    assert.equal(alerts.mock.callCount(), 1);
  });

  await t.test('overlapping ₹5 refund deliveries on a cancelled ₹10 order both succeed', async t => {
    Object.assign(payment, { id: 'pay_four', order_id: 'order_four', amount: 1000, amount_refunded: 500 });
    const cancelled = await seed('cancelled');
    await Order.updateOne({ _id: cancelled }, { $set: {
      'payment.status': 'paid', 'payment.transactionId': payment.id,
    } });
    refunds.length = 0;
    const first = { id: 'rfnd_a', payment_id: payment.id, currency: 'INR', amount: 500, status: 'processed' };
    refunds.push(first);
    const write = Order.updateOne.bind(Order);
    let gate;
    t.mock.method(Order, 'updateOne', async (...args) => {
      // Make both requests read the same original balance before either write.
      const current = gate;
      if (++current.arrivals === 2) current.release();
      await current.ready;
      return write(...args);
    });
    async function deliver(refundId, amount, status) {
      const { promise, resolve } = Promise.withResolvers();
      gate = { ready: promise, release: resolve, arrivals: 0 };
      const results = await Promise.allSettled([send(processed(refundId)), send(processed(refundId))]);
      for (const result of results) if (result.status === 'rejected') throw result.reason;
      const saved = await Order.findById(cancelled);
      assert.equal(saved.payment.refundedPaise, amount);
      assert.equal(saved.payment.status, status);
      assert.equal(saved.orderStatus, 'cancelled');
      assert.equal(alerts.mock.callCount(), 1);
    }
    await deliver(first.id, 500, 'paid');
    refunds.push({ ...first, id: 'rfnd_b' });
    Object.assign(payment, { amount_refunded: 1000, status: 'refunded' });
    await deliver('rfnd_b', 1000, 'refunded');
  });

  await t.test('an unresolved write conflict still requests a retry', async t => {
    Object.assign(payment, { id: 'pay_conflict', order_id: 'order_conflict' });
    await seed('cancelled');
    refunds.length = 0;
    refunds.push({ id: 'rfnd_conflict', payment_id: payment.id, currency: 'INR', amount: 1000, status: 'processed' });
    t.mock.method(Order, 'updateOne', async () => ({ matchedCount: 0 }));
    await send(processed('rfnd_conflict'), 503);
  });

  await t.test('a refund arriving first never confirms or sends a receipt', async () => {
    Object.assign(payment, { id: 'pay_three', order_id: 'order_three', amount: 115, amount_refunded: 115, status: 'refunded' });
    const early = await seed('placed');
    refunds.length = 0;
    refunds.push({ id: 'rfnd_early', payment_id: payment.id, currency: 'INR', amount: 115, status: 'processed' });
    await send(processed('rfnd_early'));
    await send(capture());
    const after = await Order.findById(early);
    assert.equal(after.payment.status, 'refunded');
    assert.equal(after.orderStatus, 'placed');
    assert.equal(alerts.mock.callCount(), 1);
  });
});
