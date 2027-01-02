const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fixture = require('../test-support/storeFixture');
const Session = require('../models/Session');

test('private order details stay out of logs, jobs, public responses and other accounts', async (t) => {
  const { base, products, buyer, owner, User, Order, Job } = await fixture(t);
  const records = [];
  for (const level of ['log', 'info', 'warn', 'error']) {
    t.mock.method(console, level, (...args) => records.push(args.join(' ')));
  }
  const post = async (path, input, token) => {
    const res = await fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
      body: JSON.stringify(input),
    });
    assert.match(res.headers.get('cache-control'), /no-store/);
    return { body: await res.json(), status: res.status, cookie: res.headers.get('set-cookie') };
  };
  const signup = { email: 'private@example.test', password: randomUUID(), name: 'Private Customer' };
  const other = await post('/auth/register', signup);
  assert.equal(other.status, 201);
  assert.match(other.cookie, /HttpOnly/i);
  assert.match(other.cookie, /SameSite=Strict/i);
  const rawCookie = other.cookie.split(';')[0].split('=')[1];
  const storedUser = await User.collection.findOne({ email: signup.email });
  // A transactional account is never implicit marketing permission.
  assert.ok(!storedUser.marketingConsent);
  assert.ok(!JSON.stringify(storedUser).includes(signup.password));
  const session = await Session.collection.findOne({ user: storedUser._id });
  assert.ok(session.refreshHash && !JSON.stringify(session).includes(rawCookie));
  const pin = '411001';
  const zone = {
    name: 'Fixture',
    enabled: true,
    pincodes: [pin],
    minimumPaise: 0,
    feePaise: 100,
    freeFromPaise: null,
  };
  await require('../services/deliveryService').save({ revision: 0, zones: [zone] });
  const items = [{ productId: products[1].id, variantId: products[1].variants[0].variantId, quantity: 1 }];
  const quote = await post('/delivery/quote', { pincode: pin, items }, buyer.token);
  assert.equal(quote.status, 200);
  const address = {
    street: 'Private Lane Fixture',
    recipientName: 'Test Recipient',
    recipientPhone: '9876543210',
    city: 'Pune',
    pincode: pin,
  };
  const notes = {
    cakeMessage: 'Surprise fixture',
    greetingCardMessage: 'Private note',
    dietaryNote: 'Synthetic allergy',
  };
  const marker = randomUUID();
  const input = {
    items,
    deliveryQuote: quote.body.data,
    fulfillment: {
      method: 'delivery',
      deliveryDate: '2099-06-15',
      timeSlot: 'morning_10_13',
      shippingAddress: address,
    },
    paymentMethod: 'cod',
    customizations: notes,
    cardNumber: marker,
    cvv: marker,
    razorpay_signature: marker,
  };
  const order = await post('/orders', input, buyer.token);
  assert.equal(order.status, 201);
  const saved = await Order.collection.findOne({});
  assert.equal(saved.fulfillment.shippingAddress.street, address.street);
  assert.equal(saved.customizations.dietaryNote, notes.dietaryNote);
  assert.ok(!JSON.stringify([saved, order.body]).includes(marker));
  const path = '/orders/' + saved._id;
  const read = (route, token) =>
    fetch(base + route, { headers: token ? { Authorization: 'Bearer ' + token } : {} });
  const forbidden = await read(path, other.body.token);
  assert.equal(forbidden.status, 403);
  assert.match(forbidden.headers.get('cache-control'), /no-store/);
  const allowed = await read(path, owner.token);
  assert.equal(allowed.status, 200);
  assert.match(allowed.headers.get('cache-control'), /no-store/);
  const jobs = await Job.collection.find({ order: saved._id }).toArray();
  assert.ok(jobs.length > 0);
  const catalog = await (await read('/products')).json();
  const errors = await forbidden.json();
  assert.ok(records.length >= 5);
  const exposed = JSON.stringify([records, jobs, catalog, errors]);
  for (const value of [
    marker,
    buyer.token,
    other.body.token,
    rawCookie,
    signup.email,
    signup.password,
    ...Object.values(notes),
    address.street,
    address.recipientName,
    address.recipientPhone,
  ]) {
    assert.ok(!exposed.includes(value), 'Private value escaped its intended context');
  }
  const indexes = async (model, key) =>
    (await model.collection.indexes()).find((i) => i.key[key] === 1 && i.expireAfterSeconds !== undefined);
  assert.equal((await indexes(Session, 'expiresAt')).expireAfterSeconds, 0);
  assert.equal((await indexes(Job, 'finishedAt')).expireAfterSeconds, 7 * 86400);
  assert.ok(jobs.every((j) => !j.finishedAt));
  // Logout deletes the server-side record before MongoDB TTL cleanup runs.
  const cookie = other.cookie.split(';')[0];
  const headers = { Cookie: cookie, Origin: 'http://localhost:5173' };
  const csrf = await (await fetch(base + '/auth/csrf', { headers })).json();
  const out = await fetch(base + '/auth/logout', {
    method: 'POST',
    headers: { ...headers, 'X-CSRF-Token': csrf.csrf, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(out.status, 204);
  assert.equal(await Session.countDocuments({ _id: session._id }), 0);
  assert.equal((await read('/auth/me', other.body.token)).status, 401);
});
