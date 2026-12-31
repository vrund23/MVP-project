'use strict';

const { test, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const ServiceError = require('../services/ServiceError');

const customer = { id: '000000000000000000000001', email: 'buyer@example.test' };
const item = { productId: 'abcd0123456789abcdef0123', variantId: 'first', quantity: 1 };
const fulfillment = { method: 'pickup', deliveryDate: '2099-06-15', timeSlot: 'morning_10_13' };
const checkout = paymentMethod => ({ items: [item], fulfillment, paymentMethod });
const unavailable = error => error instanceof ServiceError && error.status === 503;
let transport, sendMail, upload, destroy;

before(() => {
  // Provider clients are initialized at import time in this test's isolated process.
  for (const key of [
    'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'CLOUDINARY_URL', 'CLOUDINARY_CLOUD_NAME',
    'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET', 'EMAIL_HOST', 'EMAIL_PORT', 'EMAIL_USER',
    'EMAIL_PASS', 'EMAIL_FROM', 'KITCHEN_NOTIFICATION_EMAIL',
  ]) delete process.env[key];

  sendMail = mock.fn(async () => ({}));
  transport = mock.method(require('nodemailer'), 'createTransport', () => ({ sendMail }));
  const { uploader } = require('cloudinary').v2;
  upload = mock.method(uploader, 'upload_stream', () => { throw new Error('Unexpected upload'); });
  destroy = mock.method(uploader, 'destroy', async () => ({ result: 'ok' }));
});
after(() => mock.restoreAll());

test('without Razorpay, fresh online orders stop before pricing or reservation and COD works', async t => {
  const Order = require('../models/Order');
  const Product = require('../models/Product');
  const { createOrder } = require('../services/orderService');
  const alerts = t.mock.method(require('../services/notificationService'), 'dispatchOrderConfirmationAlerts', () => {});
  const reads = t.mock.method(Product, 'findById', async () => ({
    _id: item.productId, title: 'Cake', isAvailable: true, leadTimeHours: 6,
    variants: [{ variantId: item.variantId, label: 'Mini', stock: 3, price: 100 }],
  }));
  const writes = t.mock.method(Product, 'updateOne', async () => ({ modifiedCount: 1 }));
  const transaction = t.mock.method(Order.db, 'transaction', async fn => fn({}));
  const save = t.mock.method(Order.prototype, 'save', async function () { return this; });
  t.mock.method(Order, 'findOne', () => ({ select: () => ({ lean: async () => null }) }));

  await assert.rejects(createOrder(customer, checkout('card')), unavailable);
  await assert.rejects(createOrder(customer, checkout('online_upi'), 'new-online-order'), unavailable);
  const operations = [reads, transaction, writes, save, alerts];
  for (const operation of operations) assert.equal(operation.mock.callCount(), 0);

  const { order, replayed } = await createOrder(customer, checkout('cod'));
  assert.equal(replayed, false);
  assert.equal(order.payment.method, 'cod');
  assert.equal(order.pricing.totalAmount, 100);
  for (const operation of operations) assert.equal(operation.mock.callCount(), 1);
});

test('without Razorpay, an existing keyed card order can still be retrieved', async t => {
  const Order = require('../models/Order');
  const { createOrder } = require('../services/orderService');
  const checkoutKey = 'previous-online-order';
  // Fingerprint persisted by the previous checkout implementation for checkout('card').
  const checkoutFingerprint = '7302c9d727073fc3f2a0fece987d17a5b0f6dd167b527d731573da80aead17e6';
  t.mock.method(Order, 'findOne', filter => {
    assert.deepEqual(filter, { customer: customer.id, checkoutKey });
    return { select: () => ({ lean: async () => ({ _id: 'previous', checkoutFingerprint }) }) };
  });
  const result = await createOrder(customer, checkout('card'), checkoutKey);
  assert.deepEqual(result, { order: { _id: 'previous' }, replayed: true });
});

test('without Cloudinary, upload and deletion return 503 without calling the provider', async () => {
  const { uploadImages, deleteImage } = require('../services/uploadService');
  await assert.rejects(uploadImages([Buffer.from('fixture')]), unavailable);
  await assert.rejects(deleteImage('bakery_catalog/fixture'), unavailable);
  assert.equal(upload.mock.callCount(), 0);
  assert.equal(destroy.mock.callCount(), 0);
});

test('without SMTP credentials, all four email methods skip transport and delivery', async () => {
  const email = require('../services/emailService');
  const order = { _id: 'fixture', items: [item], fulfillment, payment: { method: 'cod', status: 'pending' } };
  await email.sendCustomerOrderReceipt(customer.email, { ...order, orderStatus: 'placed' });
  await email.sendKitchenOrderAlert(order);
  await email.sendStatusUpdateEmail(customer.email, { ...order, orderStatus: 'confirmed' });
  await email.sendCancellationEmail(customer.email, { ...order, orderStatus: 'cancelled' });
  assert.equal(transport.mock.callCount(), 0);
  assert.equal(sendMail.mock.callCount(), 0);
});
