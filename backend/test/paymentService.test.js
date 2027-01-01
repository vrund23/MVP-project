const { test, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac, randomBytes } = require('node:crypto');
const Order = require('../models/Order');
const ServiceError = require('../services/ServiceError');

const buyer = { id: 'abcdef0123456789abcdef01', role: 'customer', email: 'buyer@example.test' };
const owner = { id: 'abcdef0123456789abcdef02', role: 'owner', email: 'owner@example.test' };
const pending = {
  _id: 'abcdef0123456789abcdef03', customer: buyer.id, orderStatus: 'placed',
  payment: { method: 'card', status: 'pending', razorpayOrderId: 'order_test' },
  pricing: { totalAmount: 1.15 },
};
const captured = {
  id: 'pay_test', order_id: 'order_test', amount: 115, currency: 'INR',
  status: 'captured', captured: true, amount_refunded: 0,
};
let payments, gateway, alerts;

before(() => {
  process.env.RAZORPAY_KEY_ID = 'fixture';
  process.env.RAZORPAY_KEY_SECRET = randomBytes(32).toString('hex');
  gateway = mock.method(require('../config/razorpay').orders, 'create', async () => null);
  alerts = mock.method(require('../services/notificationService'), 'dispatchOrderConfirmationAlerts', () => {});
  payments = require('../services/paymentService');
});
after(() => mock.restoreAll());

function signed(paymentId) {
  return {
    internalOrderId: pending._id, razorpay_order_id: 'order_test', razorpay_payment_id: paymentId,
    razorpay_signature: createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update('order_test|' + paymentId).digest('hex'),
  };
}

test('gateway errors and malformed responses are safe 502s and never persist', async t => {
  t.mock.method(Order, 'findById', async () => ({ ...pending, payment: { ...pending.payment, razorpayOrderId: null } }));
  const claim = t.mock.method(Order, 'findOneAndUpdate', async () => pending);
  const save = t.mock.method(Order, 'updateOne', async () => ({ modifiedCount: 1 }));
  const valid = { id: 'order_test', currency: 'INR', amount: 115 };
  for (const result of [null, { ...valid, id: 'invalid' }, { ...valid, id: ['order_test'] },
    { ...valid, amount: [115] }, { ...valid, currency: 'USD' }, new Error('private-marker')]) {
    require('../services/reliability').checkout.reset();
    gateway.mock.mockImplementation(async () => {
      if (result instanceof Error) throw result;
      return result;
    });
    await assert.rejects(payments.createRazorpayOrder(buyer, pending._id), error => {
      assert.ok(error instanceof ServiceError);
      assert.equal(error.status, 502);
      assert.doesNotMatch(error.message, /private-marker/);
      return true;
    });
  }
  assert.equal(claim.mock.callCount(), 6);
  assert.equal(save.mock.callCount(), 0);
});

test('signed callbacks require matching, fully captured payments before writes or alerts', async t => {
  t.mock.method(Order, 'findById', async () => pending);
  const update = t.mock.method(Order, 'findOneAndUpdate', async () => null);
  const lookup = t.mock.method(require('../config/razorpay').payments, 'fetch', async () => {
    throw new Error('private-marker');
  });
  const previous = alerts.mock.callCount();
  await assert.rejects(payments.verifyPayment(buyer, signed('pay_test')), error =>
    error.status === 502 && !error.message.includes('private-marker'));
  for (const change of [{ id: 'pay_other' }, { order_id: 'order_other' }, { currency: 'USD' }, { amount: 114 }]) {
    lookup.mock.mockImplementation(async () => ({ ...captured, ...change }));
    await assert.rejects(payments.verifyPayment(buyer, signed('pay_test')), { status: 502 });
  }
  for (const change of [{ status: 'authorized' }, { captured: false }, { amount_refunded: 1 }, { status: 'refunded' }]) {
    lookup.mock.mockImplementation(async () => ({ ...captured, ...change }));
    await assert.rejects(payments.verifyPayment(buyer, signed('pay_test')), { status: 409 });
  }
  assert.equal(update.mock.callCount(), 0);
  assert.equal(alerts.mock.callCount(), previous);
});

test('overlapping signed callbacks accept only an identical transaction and notify once', async t => {
  t.mock.method(require('../config/razorpay').payments, 'fetch', async id => ({ ...captured, id }));
  const session = {};
  t.mock.method(Order.db, 'transaction', async work => work(session));
  let paid;
  t.mock.method(Order, 'findById', async () => pending);
  const update = t.mock.method(Order, 'findOneAndUpdate', async (filter, changes) => {
    assert.equal(filter['payment.status'], 'pending');
    if (paid) return null;
    paid = {
      ...pending, orderStatus: 'confirmed',
      payment: { ...pending.payment, status: 'paid', transactionId: changes.$set['payment.transactionId'] },
    };
    return paid;
  });
  const reread = t.mock.method(Order, 'findOne', async filter => {
    assert.equal(filter._id, pending._id);
    assert.equal(filter.customer, buyer.id);
    assert.equal(filter['payment.status'], 'paid');
    assert.equal(filter['payment.razorpayOrderId'], 'order_test');
    return filter['payment.transactionId'] === paid.payment.transactionId ? paid : null;
  });
  const results = await Promise.all([
    payments.verifyPayment(owner, signed('pay_test')),
    payments.verifyPayment(buyer, signed('pay_test')),
  ]);
  assert.equal(update.mock.callCount(), 2);
  assert.equal(reread.mock.callCount(), 1);
  assert.deepEqual(results.map(result => result.alreadyVerified).sort(), [false, true]);
  assert.ok(results.every(result => result.order === paid));
  await assert.rejects(payments.verifyPayment(buyer, signed('pay_other')), { name: 'ServiceError', status: 409 });
  assert.equal(alerts.mock.callCount(), 1);
  assert.deepEqual(alerts.mock.calls[0].arguments, [session, paid]);
});

test('the configured gateway transport has a finite request timeout', () => {
  const { timeout } = require('../config/razorpay').api.rq.defaults;
  assert.ok(Number.isFinite(timeout) && timeout > 0 && timeout <= 30000);
});

test('a late signed callback cannot confirm a cancelled order or trigger a receipt', async t => {
  t.mock.method(Order, 'findById', async () => ({ ...pending, orderStatus: 'cancelled' }));
  const update = t.mock.method(Order, 'findOneAndUpdate', async () => null);
  const previousAlerts = alerts.mock.callCount();
  const previousOrders = gateway.mock.callCount();
  await assert.rejects(payments.createRazorpayOrder(buyer, pending._id), { status: 409 });
  await assert.rejects(payments.verifyPayment(buyer, signed('pay_late')), { status: 409 });
  assert.equal(gateway.mock.callCount(), previousOrders);
  assert.equal(update.mock.callCount(), 0);
  assert.equal(alerts.mock.callCount(), previousAlerts);
});
