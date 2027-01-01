'use strict';

const Order = require('../models/Order');
const Product = require('../models/Product');
const User = require('../models/User');
const { validEmail, DAY } = require('../validation');
const email = require('./emailService');
const payments = require('./paymentService');
const { slotStart, financial } = require('./notificationService');
const minute = 60000;

async function reconcile(job, order, now) {
  const cancelled = order.orderStatus === 'cancelled';
  const payment = order.payment;
  if (payment.method === 'cod' || payment.status === 'refunded') return 'skipped';
  // After cancellation its own watcher covers both late captures and refunds.
  if (cancelled !== (job.event === 'order.cancelled')) return 'skipped';
  if (job.action === 'capture' && payment.status !== 'pending') return 'skipped';
  const age = now - job.createdAt;
  if (payment.razorpayOrderId || order.gatewayAttempt) await payments.reconcileOrder(order);
  const latest = await Order.findById(order._id, 'payment orderStatus').lean();
  if (!latest || latest.payment.status === 'refunded') return 'done';
  if (job.action === 'capture') {
    if (latest.payment.status !== 'pending') return 'done';
    return age < DAY ? new Date(now + 10 * minute) : 'done';
  }
  // Catch missed notifications. Reduce polling on older cancellations and
  // partial refunds. Never release stock, create charges or issue refunds.
  // Ordinary captured orders need only a first check and a next-day check.
  if (age < DAY) {
    const delay = cancelled || latest.payment.refundedPaise ? 15 * minute : DAY - age;
    return new Date(now + delay);
  }
  if (cancelled || latest.payment.refundedPaise) {
    if (age < 7 * DAY) return new Date(now + 6 * 60 * minute);
    if (cancelled && latest.payment.status === 'paid') return 'review';
  }
  return 'done';
}

async function lowStock(order) {
  const products = await Product.find({ _id: { $in: order.items.map(item => item.product) } },
    'title variants.variantId variants.label variants.stock').lean();
  const lines = [];
  for (const item of order.items) {
    const product = products.find(p => String(p._id) === String(item.product));
    const variant = product?.variants.find(v => v.variantId === item.variantId);
    if (variant?.stock <= 3) lines.push(product.title + ' — ' + variant.label + ': ' + variant.stock);
  }
  return lines;
}

async function deliver(job, order, now) {
  const { action } = job;
  const cancelled = order.orderStatus === 'cancelled';
  if (cancelled !== (action === 'cancellation')) return 'skipped';
  if (action === 'review') {
    if (order.payment.method === 'cod' || order.payment.status !== 'pending') return 'skipped';
    return email.sendOwnerNotice(order, action);
  }
  if (!cancelled && order.payment.method !== 'cod' && order.payment.status !== 'paid') return 'skipped';
  if (action === 'status' && job.status !== order.orderStatus) return 'skipped';
  if (action === 'ticket' || action === 'reminder') {
    if (!['placed', 'confirmed', 'in_kitchen'].includes(order.orderStatus)) return 'skipped';
    if (action === 'ticket') return email.sendKitchenOrderAlert(order);
    if (slotStart(order) <= now) return 'skipped';
    return email.sendOwnerNotice(order, action);
  }
  if (action === 'stock') {
    const lines = await lowStock(order);
    return lines.length ? email.sendOwnerNotice(order, action, lines) : 'skipped';
  }
  const buyer = await User.findById(order.customer, 'email').lean();
  if (!validEmail(buyer?.email)) return 'review';
  if (action === 'receipt') {
    // A delayed COD receipt must not double as a second status notification.
    return email.sendCustomerOrderReceipt(buyer.email, {
      ...order, orderStatus: job.event === 'order.placed' ? 'placed' : 'confirmed',
    });
  }
  if (action === 'status') return email.sendStatusUpdateEmail(buyer.email, order);
  if (action === 'cancellation') return email.sendCancellationEmail(buyer.email, order);
  return 'review';
}

async function execute(job, now) {
  const query = Order.findById(job.order);
  if (financial.includes(job.action)) query.select('+gatewayAttempt');
  const order = await query.lean();
  if (!order) return 'skipped';
  if (financial.includes(job.action)) return reconcile(job, order, now);
  const result = await deliver(job, order, now);
  if (result === true) return 'done';
  if (result === 'skipped' || result === 'review') return result;
  throw new Error('Delivery failed');
}

module.exports = { execute };
