'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac, randomBytes, randomUUID } = require('node:crypto');
const { Writable } = require('node:stream');
const { TOTP } = require('otpauth');
const fixture = require('../test-support/storeFixture');

// Simulate one tab. Only credentialed requests can set or send the refresh cookie.
// Leave serialization, CSRF proof, bearer headers and response handling to the client.
function storefront(t, base) {
  function storage() {
    const map = new Map();
    return { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: k => map.delete(k) };
  }
  for (const [key, value] of Object.entries({ window: new EventTarget(), localStorage: storage(), sessionStorage: storage() })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
  const raw = globalThis.fetch;
  let cookie;
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const target = new URL(url);
    assert.equal(target.origin, 'http://localhost:5000');
    assert.ok(target.pathname.startsWith('/api/'));
    const include = options.credentials === 'include';
    const headers = new Headers(options.headers);
    headers.set('Origin', 'http://localhost:5173');
    if (include && cookie) headers.set('Cookie', cookie);
    const res = await raw(base + target.pathname.slice(4) + target.search, { ...options, headers, redirect: 'error' });
    const set = res.headers.get('set-cookie');
    if (include && set) cookie = set.split(';')[0];
    return res;
  });
  return raw;
}

const sign = (secret, payload) => createHmac('sha256', secret).update(payload).digest('hex');

test('storefront sessions, delivery checkout and owner cancellation converge on the same refunded order', async t => {
  process.env.OWNER_REGISTER_SECRET = randomUUID();
  process.env.MFA_ENCRYPTION_KEY = randomBytes(32).toString('hex');
  process.env.RAZORPAY_WEBHOOK_SECRET = randomUUID();
  Object.assign(process.env, {
    CLOUDINARY_CLOUD_NAME: 'fixture', CLOUDINARY_API_KEY: 'fixture', CLOUDINARY_API_SECRET: randomUUID(),
  });
  const imageUrl = 'https://example.test/updated.webp';
  t.mock.property(require('../config/cloudinary'), 'uploader', {
    upload_stream(options, finish) {
      return new Writable({
        write(chunk, encoding, done) { done(); },
        final(done) {
          finish(null, { public_id: options.folder + '/' + options.public_id,
            secure_url: imageUrl, bytes: 44, format: options.format });
          done();
        },
      });
    },
  });
  const { base, emails, products, User } = await fixture(t);
  const raw = storefront(t, base);
  const { api } = await import('../../frontend/src/api.js');
  const { createCheckout } = await import('../../frontend/src/checkout.js');
  const { zonePayload } = await import('../../frontend/src/delivery.js');
  const { runBatch } = require('../services/jobWorker');

  const kitchen = await User.findOne({ role: 'owner' });
  const owner = { email: kitchen.email, password: randomUUID() };
  kitchen.password = owner.password;
  await kitchen.save();
  assert.equal((await api.login(owner)).needsPasscode, true);
  const setup = await api.login({ ...owner, ownerPasscode: process.env.OWNER_REGISTER_SECRET });
  assert.equal(setup.token, undefined);
  const enrolled = await api.verifyMfa({
    challengeId: setup.challengeId, code: new TOTP({ secret: setup.setupKey }).generate(),
  });
  assert.deepEqual(enrolled.user.capabilities, {
    onlinePayments: true, catalogUploads: true, transactionalEmail: true,
  });
  const restored = await api.restore();
  assert.equal(restored.user.role, 'owner');
  assert.deepEqual(restored.user.capabilities, enrolled.user.capabilities);
  // Edit an unpublished cake through the same multipart uploader and editor as the owner.
  const { formFor, productPayload } = await import('../../frontend/src/catalogForm.js');
  const hidden = (await api.getOwnerProducts({ search: products[0].title })).data[0];
  assert.equal(hidden.isAvailable, false);
  const upload = new FormData();
  const pixel = Buffer.from('UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAgA0JaQAA3AA/vuUAAA=', 'base64');
  upload.append('image', new Blob([pixel], { type: 'image/webp' }), 'pixel.webp');
  const form = formFor(hidden);
  form.variants[0].imageUrl = (await api.uploadImage(upload)).data.imageUrl;
  await api.updateProduct(hidden._id, productPayload(form, hidden));
  await assert.rejects(api.getProductById(hidden._id), { status: 404 });
  await api.updateProduct(hidden._id, { isAvailable: true });

  const pin = '411001';
  const zones = zonePayload([{ name: 'Local', pincodes: pin, enabled: true, fee: '25.50', minimum: '0', freeFrom: '' }]);
  const { revision } = (await api.getDeliveryZones()).data;
  assert.deepEqual((await api.saveDeliveryZones({ revision, zones })).data.zones, zones);
  await api.logout();
  await assert.rejects(api.getDeliveryZones(), { status: 401 });

  const customer = { email: 'buyer@example.test', password: randomUUID() };
  const buyer = await api.register({ ...customer, name: 'Buyer' });
  assert.equal((await api.restore()).user.id, buyer.user.id);
  await assert.rejects(api.getDeliveryZones(), { status: 403 });
  const cake = (await api.getProductById(hidden._id)).data;
  assert.equal(cake.variants[0].imageUrl, imageUrl);
  const stock = async () => (await api.getProductById(cake._id)).data.variants[0].stock;
  const items = [{ productId: cake._id, variantId: cake.variants[0].variantId, quantity: 1 }];
  const deliveryQuote = (await api.deliveryQuote({ items, pincode: pin })).data;
  const checkout = createCheckout(buyer.user.id);
  const order = await checkout.place({
    items, deliveryQuote, paymentMethod: 'card',
    fulfillment: {
      method: 'delivery', timeSlot: 'evening_18_21', deliveryDate: '2099-06-15',
      shippingAddress: { recipientName: 'Buyer', recipientPhone: '9876543210', street: 'Fixture Lane', city: 'Pune', pincode: pin },
    },
  });
  assert.equal(order.pricing.deliveryFee, 25.5);
  assert.equal(await stock(), cake.variants[0].stock - 1);

  const gateway = require('../config/razorpay').payments;
  const payment = { id: 'pay_fixture', status: 'captured', captured: true, amount_refunded: 0, currency: 'INR' };
  t.mock.method(gateway, 'fetch', async () => ({ ...payment }));
  const paid = await checkout.pay(order, async ({ razorpayOrderId, amount }) => {
    assert.equal(amount, deliveryQuote.itemsPaise + 2550);
    Object.assign(payment, { order_id: razorpayOrderId, amount });
    return {
      razorpay_order_id: razorpayOrderId, razorpay_payment_id: payment.id,
      razorpay_signature: sign(process.env.RAZORPAY_KEY_SECRET, razorpayOrderId + '|' + payment.id),
    };
  });
  assert.equal(paid.orderStatus, 'confirmed');
  await runBatch();
  assert.equal(emails.sendKitchenOrderAlert.mock.callCount(), 1);
  assert.equal(emails.sendCustomerOrderReceipt.mock.callCount(), 1);
  await api.logout();

  const step = await api.login(owner);
  await api.verifyMfa({ challengeId: step.challengeId, code: enrolled.recoveryCodes[0] });
  const ticket = (await api.getAllOrders({ status: 'confirmed' })).data[0];
  assert.equal(ticket._id, order._id);
  await api.cancelOrder(ticket._id, 'Owner cancellation');
  await runBatch();
  assert.equal(emails.sendCancellationEmail.mock.callCount(), 1);
  assert.equal(await stock(), cake.variants[0].stock);

  // The gateway sends a signed event. Neither dashboard writes its own refund status.
  Object.assign(payment, { status: 'refunded', amount_refunded: payment.amount });
  const entity = { id: 'rfnd_fixture', payment_id: payment.id, currency: 'INR', amount: payment.amount, status: 'processed' };
  t.mock.method(gateway, 'fetchMultipleRefund', async () => ({ items: [entity] }));
  const body = JSON.stringify({ event: 'refund.processed', payload: { refund: { entity } } });
  const response = await raw(base + '/payments/webhook', {
    method: 'POST', body, redirect: 'error',
    headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': sign(process.env.RAZORPAY_WEBHOOK_SECRET, body) },
  });
  assert.equal(response.status, 200);
  const refunded = (await api.getAllOrders({ status: 'cancelled' })).data[0];
  assert.equal(refunded.payment.status, 'refunded');
  assert.equal(refunded.payment.refundedPaise, payment.amount);
  await api.logout(true);
  await api.login(customer);
  const mine = (await api.getMyOrders()).data[0];
  assert.equal(mine._id, order._id);
  assert.equal(mine.orderStatus, 'cancelled');
  assert.deepEqual(mine.payment, refunded.payment);

  // COD fulfillment and cash receipt are separate actions. The app must keep
  // delivery intact when it sends a payment-only PATCH.
  const pickup = await checkout.place({
    items, paymentMethod: 'cod', expectedItemsPaise: deliveryQuote.itemsPaise,
    fulfillment: { method: 'pickup', timeSlot: 'afternoon_14_17', deliveryDate: '2099-06-16' },
  });
  const id = pickup._id;
  await assert.rejects(api.updateOrderStatus(id, undefined, 'paid'), { status: 403 });
  await api.logout();
  const next = await api.login(owner);
  await api.verifyMfa({ challengeId: next.challengeId, code: enrolled.recoveryCodes[1] });
  for (const status of ['confirmed', 'in_kitchen', 'ready_for_pickup', 'delivered']) {
    const updated = (await api.updateOrderStatus(id, status)).data;
    assert.equal(updated.orderStatus, status);
    assert.equal(updated.payment.status, 'pending');
    if (status === 'in_kitchen') await assert.rejects(api.cancelOrder(id, 'Too late'), { status: 400 });
  }
  const receipt = (await api.updateOrderStatus(id, undefined, 'paid')).data;
  assert.equal(receipt.orderStatus, 'delivered');
  assert.equal(receipt.payment.status, 'paid');
  await api.logout();
  await api.login(customer);
  const completed = (await api.getOrderById(id)).data;
  assert.equal(completed.payment.status, 'paid');
  assert.equal(completed.orderStatus, 'delivered');
  assert.equal(await stock(), cake.variants[0].stock - 1);
  await api.logout();
});
