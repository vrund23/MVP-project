const crypto = require('node:crypto');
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

// A signed checkout response can arrive before the payment is captured.
async function requireCapturedPayment(order, paymentId) {
  const amount = toPaise(order.pricing.totalAmount);
  if (!amount) throw new ServiceError(409, 'Order amount requires review.');
  let payment;
  try {
    payment = await razorpay.payments.fetch(paymentId);
  } catch {
    throw new ServiceError(502, 'Unable to check payment. Retry verification before paying again.');
  }
  if (payment?.id !== paymentId || payment.order_id !== order.payment.razorpayOrderId ||
      payment.currency !== 'INR' || payment.amount !== amount) {
    throw new ServiceError(502, 'Payment details do not match this order.');
  }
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
  await requireCapturedPayment(order, paymentId);
  const updated = await Order.findOneAndUpdate(
    { ...pendingFilter(order), 'payment.razorpayOrderId': gatewayId },
    { $set: {
      'payment.status': 'paid', 'payment.transactionId': paymentId,
      orderStatus: 'confirmed',
    } },
    { returnDocument: 'after', runValidators: true },
  );
  if (!updated) {
    // Concurrent signed retries can both read pending. Only the identical payment succeeds.
    const paid = await Order.findOne({
      ...purchase(order), 'payment.razorpayOrderId': gatewayId,
      'payment.status': 'paid', 'payment.transactionId': paymentId,
    });
    if (!paid) throw new ServiceError(409, 'Payment or order status has changed.');
    return { order: paid, alreadyVerified: true };
  }
  // When the owner assists with checkout the receipt still goes to the buyer.
  dispatchOrderConfirmationAlerts(String(updated.customer) === actor.id ? actor.email : null, updated);
  return { order: updated, alreadyVerified: false };
};
