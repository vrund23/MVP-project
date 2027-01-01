const crypto = require('node:crypto');
const { checkout, gatewayReads, providerError } = require('./reliability');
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

const receipt = id => 'rcpt_' + id;
const inProgress = () => Object.assign(
  new ServiceError(409, 'Payment setup is in progress. Refresh My Orders before trying again.'),
  { retryMs: 5000 },
);

async function readGateway(read, message) {
  return gatewayReads.run(async () => {
    try {
      return await read();
    } catch (error) {
      throw providerError(error, message);
    }
  });
}

function validateGateway(gateway, orderId, amount) {
  if (!validGatewayId(gateway?.id) || gateway.currency !== 'INR' ||
      (gateway.amount !== amount && gateway.amount !== String(amount)) ||
      (gateway.receipt != null && gateway.receipt !== receipt(orderId)) ||
      (gateway.notes?.orderId != null && gateway.notes.orderId !== String(orderId))) {
    throw new ServiceError(502, 'Unexpected payment gateway response.');
  }
}

async function findReceipt(orderId, amount) {
  const result = await readGateway(() => razorpay.orders.all({ receipt: receipt(orderId), count: 2 }),
    'Unable to check the existing payment order. Do not pay again.');
  const match = result?.items?.[0];
  if (!Array.isArray(result?.items) || result.items.length !== 1 ||
      match?.receipt !== receipt(orderId) || match.notes?.orderId !== String(orderId)) {
    throw new ServiceError(503, 'Payment setup needs review. Check My Orders and do not pay again.');
  }
  validateGateway(match, orderId, amount);
  return match;
}

// A single MongoDB write claims the right to create. Never hold a transaction
// across a provider call. An expired claim permits only a read by receipt.
async function prepareGateway(order, amount, recoverOnly = false) {
  const filter = { ...pendingFilter(order), 'payment.razorpayOrderId': null };
  const token = crypto.randomUUID();
  const now = new Date();
  const claim = extra => Order.findOneAndUpdate({ ...filter, ...extra }, {
    $set: { gatewayAttempt: { token, until: new Date(now.getTime() + 60000) } },
  }, { timestamps: false });
  const creating = !recoverOnly && await claim({ gatewayAttempt: null });
  if (!creating && !await claim({ 'gatewayAttempt.until': { $lte: now } })) {
    const saved = await Order.findOne(pendingFilter(order));
    if (validGatewayId(saved?.payment.razorpayOrderId)) return saved.payment.razorpayOrderId;
    throw inProgress();
  }
  const owned = { ...filter, 'gatewayAttempt.token': token };
  let gateway;
  try {
    if (creating) {
      gateway = await checkout.run(async () => {
        try {
          const created = await razorpay.orders.create({
            amount, currency: 'INR', receipt: receipt(order._id), notes: { orderId: String(order._id) },
          });
          validateGateway(created, order._id, amount);
          return created;
        } catch (error) {
          const safe = providerError(error, 'Unable to confirm payment setup. Retry from My Orders.');
          // Only an explicit rejection before creation permits a fresh attempt.
          safe.rejected = [400, 401, 403, 422, 429].includes(error?.statusCode);
          throw safe;
        }
      });
    } else {
      gateway = await findReceipt(order._id, amount);
    }
  } catch (error) {
    if (creating && (error.deferred || error.rejected)) {
      await Order.updateOne(owned, { $unset: { gatewayAttempt: 1 } }, { timestamps: false });
    }
    throw error;
  }
  const result = await Order.updateOne(owned, {
    $set: { 'payment.razorpayOrderId': gateway.id }, $unset: { gatewayAttempt: 1 },
  });
  if (result.modifiedCount !== 1) throw inProgress();
  return gateway.id;
}

exports.createRazorpayOrder = async (actor, orderId) => {
  const order = await authorizedOrder(actor, orderId);
  if (!pendingPayment(order)) throw new ServiceError(409, 'This order cannot accept online payment.');
  const amount = toPaise(order.pricing.totalAmount);
  if (!amount) throw new ServiceError(400, 'Order total is invalid for online payment.');
  const gatewayId = order.payment.razorpayOrderId ?? await prepareGateway(order, amount);
  if (!validGatewayId(gatewayId)) throw new ServiceError(502, 'Unexpected payment gateway response.');
  return {
    razorpayOrderId: gatewayId, amount, currency: 'INR',
    keyId: razorpay.key_id, internalOrderId: order._id,
  };
};

function fetchPayment(paymentId) {
  return readGateway(() => razorpay.payments.fetch(paymentId),
    'Unable to check payment. Retry verification before paying again.');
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
  const list = await readGateway(() => razorpay.payments.fetchMultipleRefund(payment.id, { count: 100 }),
    'Unable to check refunds.');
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
  if (razorpay && !order.payment.razorpayOrderId && order.gatewayAttempt && pendingPayment(order)) {
    const amount = toPaise(order.pricing.totalAmount);
    if (!amount) throw new ServiceError(409, 'Invalid payment amount.');
    order.payment.razorpayOrderId = await prepareGateway(order, amount, true);
  }
  const gatewayId = order.payment.razorpayOrderId;
  if (!razorpay || !validGatewayId(gatewayId)) throw new ServiceError(503, 'Payment lookup unavailable.');
  let id = order.payment.transactionId;
  if (!id) {
    const list = await readGateway(() => razorpay.orders.fetchPayments(gatewayId),
      'Unable to check payments.');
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
