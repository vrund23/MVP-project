const crypto = require('node:crypto');
const { readJson } = require('../serialization');
const { webhookSecret } = require('../config/environment');
const { toPaise } = require('../money');
const razorpay = require('../config/razorpay');
const Order = require('../models/Order');
const ServiceError = require('./ServiceError');
const { dispatchOrderConfirmationAlerts } = require('./notificationService');

function validGatewayId(id) {
  return typeof id === 'string' && /^order_[A-Za-z0-9_]+$/.test(id);
}

// Both payment operations require the buyer or the current owner.
async function authorizedOrder(actor, id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{24}$/i.test(id)) {
    throw new ServiceError(400, 'A valid order ID is required.');
  }
  const order = await Order.findById(id);
  if (!order) throw new ServiceError(404, 'Order not found.');
  if (actor.role !== 'owner' && String(order.customer) !== actor.id) {
    throw new ServiceError(403, 'Permission denied.');
  }
  if (!razorpay) throw new ServiceError(503, 'Online payment is unavailable.');
  return order;
}

function pendingPayment(order) {
  return ['online_upi', 'card'].includes(order.payment.method) &&
    order.payment.status === 'pending' && ['placed', 'confirmed'].includes(order.orderStatus);
}

// Both the write and any duplicate callback must match the authorized purchase.
function purchase(order) {
  return {
    _id: order._id, customer: order.customer, 'payment.method': order.payment.method,
    'pricing.totalAmount': order.pricing.totalAmount,
  };
}

function pendingFilter(order) {
  return { ...purchase(order), orderStatus: order.orderStatus, 'payment.status': 'pending' };
}

async function createGatewayOrder(orderId, amount) {
  let gateway;
  try {
    gateway = await razorpay.orders.create({
      amount, currency: 'INR', receipt: 'rcpt_' + orderId,
      notes: { orderId: String(orderId) },
    });
  } catch {
    throw new ServiceError(502, 'Unable to create a payment gateway order.');
  }
  if (!validGatewayId(gateway?.id) || gateway.currency !== 'INR' ||
      (gateway.amount !== amount && gateway.amount !== String(amount))) {
    throw new ServiceError(502, 'Unexpected payment gateway response.');
  }
  return gateway.id;
}

exports.createRazorpayOrder = async (actor, orderId) => {
  const order = await authorizedOrder(actor, orderId);
  if (!pendingPayment(order)) throw new ServiceError(409, 'This order cannot accept online payment.');

  const amount = toPaise(order.pricing.totalAmount);
  if (!amount) throw new ServiceError(400, 'Order total is invalid for online payment.');
  let gatewayId = order.payment.razorpayOrderId;
  if (gatewayId == null) {
    gatewayId = await createGatewayOrder(order._id, amount);
    // A retry reuses the saved ID. Never overwrite another checkout in progress.
    const result = await Order.updateOne(
      { ...pendingFilter(order), 'payment.razorpayOrderId': null },
      { $set: { 'payment.razorpayOrderId': gatewayId } },
    );
    if (result.modifiedCount !== 1) throw new ServiceError(409, 'Order changed. Please retry checkout.');
  } else if (!validGatewayId(gatewayId)) {
    throw new ServiceError(502, 'Unexpected payment gateway response.');
  }
  return {
    razorpayOrderId: gatewayId, amount, currency: 'INR',
    keyId: razorpay.key_id, internalOrderId: order._id,
  };
};

async function fetchPayment(paymentId) {
  try {
    return await razorpay.payments.fetch(paymentId);
  } catch {
    throw new ServiceError(502, 'Unable to check payment. Retry verification before paying again.');
  }
}

function checkPayment(order, paymentId, payment) {
  const amount = toPaise(order.pricing.totalAmount);
  if (!amount) throw new ServiceError(409, 'Order amount requires review.');
  if (payment?.id !== paymentId || payment.order_id !== order.payment.razorpayOrderId ||
      payment.currency !== 'INR' || payment.amount !== amount) {
    throw new ServiceError(502, 'Payment details do not match this order.');
  }
}

// A signed checkout response can arrive before the payment is captured.
function requireCapturedPayment(payment) {
  if (payment.status !== 'captured' || payment.captured !== true || payment.amount_refunded !== 0) {
    throw new ServiceError(409, 'Payment capture is unconfirmed. Check the payment before retrying.');
  }
}

exports.verifyPayment = async (actor, values) => {
  const { internalOrderId, razorpay_order_id, razorpay_payment_id: paymentId, razorpay_signature } = values;
  if (!validGatewayId(razorpay_order_id) ||
      typeof paymentId !== 'string' || !/^pay_[A-Za-z0-9_]+$/.test(paymentId) ||
      typeof razorpay_signature !== 'string' || !/^[0-9a-f]{64}$/i.test(razorpay_signature)) {
    throw new ServiceError(400, 'Invalid payment verification parameters.');
  }
  const order = await authorizedOrder(actor, internalOrderId);

  // Use the server's original Razorpay order ID, never a replacement from the browser.
  const gatewayId = order.payment.razorpayOrderId;
  if (gatewayId !== razorpay_order_id) throw new ServiceError(400, 'Payment verification failed.');
  const expected = crypto.createHmac('sha256', razorpay.key_secret)
    .update(gatewayId + '|' + paymentId).digest();
  if (!crypto.timingSafeEqual(expected, Buffer.from(razorpay_signature, 'hex'))) {
    throw new ServiceError(400, 'Payment verification failed.');
  }
  if (order.payment.status === 'paid' && order.payment.transactionId === paymentId) {
    return { order, alreadyVerified: true };
  }
  if (!pendingPayment(order)) throw new ServiceError(409, 'Order is no longer payable.');
  const payment = await fetchPayment(paymentId);
  checkPayment(order, paymentId, payment);
  requireCapturedPayment(payment);
  return confirmPayment(order, paymentId);
};

// The callback and the webhook compete for a single pending-to-paid transition.
async function confirmPayment(order, paymentId) {
  const gatewayId = order.payment.razorpayOrderId;
  const updated = await Order.db.transaction(async session => {
    const paid = await Order.findOneAndUpdate(
      { ...pendingFilter(order), 'payment.razorpayOrderId': gatewayId },
      { $set: {
        'payment.status': 'paid', 'payment.transactionId': paymentId,
        orderStatus: 'confirmed',
      } },
      { session, returnDocument: 'after', runValidators: true },
    );
    if (paid) await dispatchOrderConfirmationAlerts(session, paid);
    return paid;
  });
  if (!updated) {
    // Concurrent signed retries can both read pending. Only the identical payment succeeds.
    const paid = await Order.findOne({
      ...purchase(order), 'payment.razorpayOrderId': gatewayId,
      'payment.status': 'paid', 'payment.transactionId': paymentId,
    });
    if (!paid) throw new ServiceError(409, 'Payment or order status has changed.');
    return { order: paid, alreadyVerified: true };
  }
  return { order: updated, alreadyVerified: false };
}

function signedEvent(body, signature) {
  const secret = webhookSecret();
  if (!secret || !razorpay) throw new ServiceError(503, 'Payment webhook is unavailable.');
  if (!Buffer.isBuffer(body)) throw new ServiceError(415, 'JSON is required.');
  if (typeof signature !== 'string' || !/^[0-9a-f]{64}$/i.test(signature) ||
      !crypto.timingSafeEqual(crypto.createHmac('sha256', secret).update(body).digest(), Buffer.from(signature, 'hex'))) {
    throw new ServiceError(400, 'Invalid webhook signature.');
  }
  try {
    const data = JSON.parse(body.toString('utf8'), readJson);
    if (typeof data?.event === 'string') return data;
  } catch {
    // Do not echo the provider payload or parser error.
  }
  throw new ServiceError(400, 'Invalid webhook event.');
}

// A payment's refunded amount alone can include refunds still being processed.
// Cross-check the cumulative amount so retries never add the same refund twice.
async function processedRefunds(payment, refundId) {
  let list;
  try {
    list = await razorpay.payments.fetchMultipleRefund(payment.id, { count: 100 });
  } catch {
    throw new ServiceError(502, 'Unable to check refunds.');
  }
  const ids = new Set();
  let total = 0;
  if (!Array.isArray(list?.items)) throw new ServiceError(502, 'Invalid refund list.');
  for (const refund of list.items) {
    if (refund?.status !== 'processed') continue;
    if (refund.payment_id !== payment.id || refund.currency !== 'INR' ||
        typeof refund.id !== 'string' || !/^rfnd_[A-Za-z0-9_]+$/.test(refund.id) ||
        ids.has(refund.id) || !Number.isSafeInteger(refund.amount) || refund.amount <= 0) {
      throw new ServiceError(502, 'Invalid refund details.');
    }
    total += refund.amount;
    ids.add(refund.id);
  }
  if (!total || total > payment.amount || total !== payment.amount_refunded || (refundId && !ids.has(refundId))) {
    throw new ServiceError(503, 'Refund records require reconciliation.');
  }
  return total;
}

exports.handleWebhook = async (body, signature) => {
  const { event, payload } = signedEvent(body, signature);
  if (!['payment.captured', 'refund.processed'].includes(event)) return;
  const refund = event === 'refund.processed';
  const entity = refund ? payload?.refund?.entity : payload?.payment?.entity;
  const paymentId = refund ? entity?.payment_id : entity?.id;
  if (typeof paymentId !== 'string' || !/^pay_[A-Za-z0-9_]+$/.test(paymentId) ||
      (refund && (typeof entity.id !== 'string' || !/^rfnd_[A-Za-z0-9_]+$/.test(entity.id)))) {
    throw new ServiceError(400, 'Invalid webhook reference.');
  }

  await reconcile(paymentId, refund ? entity.id : null);
};

// Only internal jobs use this entry point. Fetch from the configured account,
// binding the lookup to both the local order and its saved gateway order.
exports.reconcileOrder = async order => {
  const gatewayId = order.payment.razorpayOrderId;
  if (!razorpay || !validGatewayId(gatewayId)) throw new ServiceError(503, 'Payment lookup unavailable.');
  let id = order.payment.transactionId;
  if (!id) {
    const list = await razorpay.orders.fetchPayments(gatewayId);
    if (!Array.isArray(list?.items)) throw new ServiceError(502, 'Invalid payment list.');
    const candidates = list.items.filter(item => ['captured', 'refunded'].includes(item?.status));
    if (!candidates.length) return;
    if (candidates.length !== 1 || candidates[0].order_id !== gatewayId) {
      throw new ServiceError(409, 'Payment requires manual review.');
    }
    id = candidates[0].id;
  }
  if (typeof id !== 'string' || !/^pay_[A-Za-z0-9_]+$/.test(id)) {
    throw new ServiceError(502, 'Invalid payment reference.');
  }
  await reconcile(id, null, order);
};

async function reconcile(paymentId, refundId, expected) {
  // Only use the event as a lookup hint. The account can serve multiple stores.
  const payment = await fetchPayment(paymentId);
  if (payment?.id !== paymentId) throw new ServiceError(502, 'Invalid payment reference.');
  if (expected && payment.order_id !== expected.payment.razorpayOrderId) {
    throw new ServiceError(409, 'Payment does not match the scheduled order.');
  }
  if (!validGatewayId(payment.order_id)) return;
  const matches = await Order.find({ 'payment.razorpayOrderId': payment.order_id }).limit(2);
  if (!matches.length) return;
  const [order] = matches;
  if ((expected && !order._id.equals(expected._id)) || matches.length !== 1 || !['card', 'online_upi'].includes(order.payment.method) ||
      (order.payment.transactionId && order.payment.transactionId !== paymentId) ||
      !['pending', 'paid', 'refunded'].includes(order.payment.status)) {
    throw new ServiceError(409, 'Payment requires manual review.');
  }
  checkPayment(order, paymentId, payment);
  if (payment.captured !== true || !['captured', 'refunded'].includes(payment.status)) {
    throw new ServiceError(503, 'Capture is unconfirmed.');
  }
  const refundedPaise = refundId || payment.amount_refunded !== 0
    ? await processedRefunds(payment, refundId) : 0;
  if (payment.status === 'refunded' && refundedPaise !== payment.amount) {
    throw new ServiceError(503, 'Refund records require reconciliation.');
  }
  if (order.payment.status === 'refunded' ||
      (order.payment.status === 'paid' && refundedPaise <= (order.payment.refundedPaise || 0))) return;
  if (!refundedPaise && pendingPayment(order)) {
    await confirmPayment(order, paymentId);
    return;
  }

  // A late capture on a cancellation needs a refund. A refund may also arrive
  // first. Neither operation may reopen an order, restock it or alert the kitchen.
  const result = await Order.updateOne({
    ...purchase(order), orderStatus: order.orderStatus,
    'payment.razorpayOrderId': payment.order_id, 'payment.status': order.payment.status,
    'payment.transactionId': { $in: order.payment.transactionId ? [paymentId] : [null, ''] },
    'payment.refundedPaise': { $in: order.payment.refundedPaise ? [order.payment.refundedPaise] : [0, null] },
  }, { $set: {
    'payment.transactionId': paymentId, 'payment.refundedPaise': refundedPaise,
    'payment.status': refundedPaise === payment.amount ? 'refunded' : 'paid',
  } }, { runValidators: true });
  if (result.matchedCount) return;

  // Another delivery may have committed first. Acknowledge only if this
  // purchase and transaction already reflect this refund or a later one.
  const applied = await Order.exists({
    ...purchase(order), 'payment.razorpayOrderId': payment.order_id,
    'payment.transactionId': paymentId,
    $or: [
      { 'payment.status': 'paid', 'payment.refundedPaise': { $gte: refundedPaise, $lt: payment.amount } },
      { 'payment.status': 'refunded', 'payment.refundedPaise': payment.amount },
    ],
  });
  if (!applied) throw new ServiceError(503, 'Retry payment reconciliation.');
}
