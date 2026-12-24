const crypto = require('node:crypto');
const { toPaise } = require('../money');
const razorpay = require('../config/razorpay');
const Order = require('../models/Order');
const { dispatchOrderConfirmationAlerts } = require('../services/notificationService');

function fail(res, status, message) {
  return res.status(status).json({ success: false, message });
}

// Both payment endpoints require the buyer or the current owner.
async function authorizedOrder(req, res, id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{24}$/i.test(id)) {
    fail(res, 400, 'A valid order ID is required.');
    return null;
  }
  const order = await Order.findById(id);
  if (!order) {
    fail(res, 404, 'Order not found.');
    return null;
  }
  if (req.user.role !== 'owner' && String(order.customer) !== req.user.id) {
    fail(res, 403, 'Permission denied.');
    return null;
  }
  if (!razorpay) {
    fail(res, 503, 'Online payment is unavailable.');
    return null;
  }
  return order;
}

function pendingPayment(order) {
  return ['online_upi', 'card'].includes(order.payment.method) &&
    order.payment.status === 'pending' && ['placed', 'confirmed'].includes(order.orderStatus);
}

// Recheck eligibility at write time, including races with cancellation and callbacks.
function paymentFilter(order) {
  return {
    _id: order._id, customer: order.customer, orderStatus: order.orderStatus,
    'payment.method': order.payment.method, 'payment.status': 'pending',
    'pricing.totalAmount': order.pricing.totalAmount,
  };
}

exports.createRazorpayOrder = async (req, res) => {
  const order = await authorizedOrder(req, res, req.body.orderId);
  if (!order) return;
  if (!pendingPayment(order)) return fail(res, 409, 'This order cannot accept online payment.');

  const amount = toPaise(order.pricing.totalAmount);
  if (!amount) return fail(res, 400, 'Order total is invalid for online payment.');
  let gatewayId = order.payment.razorpayOrderId;
  if (!gatewayId) {
    const gateway = await razorpay.orders.create({
      amount, currency: 'INR', receipt: 'rcpt_' + order._id,
      notes: { orderId: String(order._id) },
    });
    if (!gateway.id || Number(gateway.amount) !== amount || gateway.currency !== 'INR') {
      return fail(res, 502, 'Unexpected payment gateway response.');
    }
    gatewayId = gateway.id;
    // A retry reuses the saved ID. Never overwrite another checkout in progress.
    const result = await Order.updateOne(
      { ...paymentFilter(order), 'payment.razorpayOrderId': null },
      { $set: { 'payment.razorpayOrderId': gatewayId } },
    );
    if (result.modifiedCount !== 1) return fail(res, 409, 'Order changed. Please retry checkout.');
  }
  res.json({
    success: true,
    data: {
      razorpayOrderId: gatewayId, amount, currency: 'INR',
      keyId: process.env.RAZORPAY_KEY_ID, internalOrderId: order._id,
    },
  });
};

exports.verifyPayment = async (req, res) => {
  const { internalOrderId, razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
  if (typeof razorpay_order_id !== 'string' || !/^order_[A-Za-z0-9_]+$/.test(razorpay_order_id) ||
      typeof razorpay_payment_id !== 'string' || !/^pay_[A-Za-z0-9_]+$/.test(razorpay_payment_id) ||
      typeof razorpay_signature !== 'string' || !/^[0-9a-f]{64}$/i.test(razorpay_signature)) {
    return fail(res, 400, 'Invalid payment verification parameters.');
  }
  const order = await authorizedOrder(req, res, internalOrderId);
  if (!order) return;

  // Use the server's original Razorpay order ID, never a replacement from the browser.
  const gatewayId = order.payment.razorpayOrderId;
  if (!gatewayId || gatewayId !== razorpay_order_id) {
    return fail(res, 400, 'Payment verification failed.');
  }
  const expected = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(gatewayId + '|' + razorpay_payment_id).digest();
  if (!crypto.timingSafeEqual(expected, Buffer.from(razorpay_signature, 'hex'))) {
    return fail(res, 400, 'Payment verification failed.');
  }

  if (order.payment.status === 'paid' && order.payment.transactionId === razorpay_payment_id) {
    return res.json({ success: true, message: 'Payment already verified.', data: order });
  }
  if (!pendingPayment(order)) return fail(res, 409, 'Order is no longer payable.');
  const updated = await Order.findOneAndUpdate(
    { ...paymentFilter(order), 'payment.razorpayOrderId': gatewayId },
    { $set: {
      'payment.status': 'paid', 'payment.transactionId': razorpay_payment_id,
      orderStatus: 'confirmed',
    } },
    { returnDocument: 'after', runValidators: true },
  );
  if (!updated) return fail(res, 409, 'Payment or order status has changed.');
  // When the owner assists with checkout the receipt still goes to the buyer.
  dispatchOrderConfirmationAlerts(String(updated.customer) === req.user.id ? req.user.email : null, updated);
  res.json({ success: true, message: 'Payment verified successfully. Order confirmed.', data: updated });
};