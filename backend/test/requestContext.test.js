const { test, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID, randomBytes } = require('node:crypto');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { getRequestContext, requestLogFields } = require('../middleware/requestContext');
const { users, mockAccounts } = require('../test-support/accounts');
const Order = require('../models/Order');
const Product = require('../models/Product');

const origin = 'https://shop.example.test';
const id = 'abcdef0123456789abcdef01';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
let server, base, tokens, deliver;

before(async () => {
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  process.env.FRONTEND_URL = origin;
  process.env.EMAIL_USER = 'sender@example.test';
  process.env.EMAIL_PASS = randomBytes(32).toString('hex');
  process.env.KITCHEN_NOTIFICATION_EMAIL = 'kitchen@example.test';
  users.customer.email = 'buyer@example.test';
  tokens = mockAccounts(mock);
  mock.method(require('nodemailer'), 'createTransport', () => ({ sendMail: mail => deliver(mail) }));
  server = require('../app').listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port + '/api';
});

after(() => {
  server?.close();
  server?.closeAllConnections();
  mock.restoreAll();
});

async function request(path, status, { role, headers, body, method = body ? 'POST' : 'GET' } = {}) {
  const res = await fetch(base + path, {
    method, body, headers: {
      ...(role && { Authorization: 'Bearer ' + tokens[role] }),
      ...(body && { 'Content-Type': 'application/json' }),
      ...headers,
    },
  });
  const text = await res.text();
  assert.equal(res.status, status, method + ' ' + path);
  const requestId = res.headers.get('x-request-id');
  if (res.headers.get('cache-control')?.startsWith('public')) {
    assert.equal(requestId, null);
  } else {
    assert.match(requestId, uuid);
    assert.ok(!text.includes(requestId));
  }
  assert.doesNotMatch(text, /private-marker/);
  return { requestId, headers: res.headers };
}

test('references are fresh, server-generated and available even on early returns', async () => {
  const supplied = randomUUID();
  const headers = { Origin: origin, 'X-Request-ID': supplied };
  const a = await request('/health', 200, { headers });
  const b = await request('/health', 200, { headers });
  assert.equal(new Set([supplied, a.requestId, b.requestId]).size, 3);
  assert.match(a.headers.get('access-control-expose-headers'), /x-request-id/i);
  await request('/orders', 204, { method: 'OPTIONS', headers: { Origin: origin } });
  await request('/health', 403, { headers: { Origin: 'https://denied.example.test' } });
  await request('/orders', 401);
  await request('/missing', 404);
  await request('/auth/login', 400, { body: '{"private-marker":' });
});

test('overlapping owner and customer requests keep separate verified identities', { timeout: 5000 }, async t => {
  const gate = Promise.withResolvers();
  const seen = new Map();
  t.mock.method(Order, 'findById', key => ({
    populate() { return this; },
    async lean() {
      seen.set(key, getRequestContext());
      if (seen.size === 2) gate.resolve();
      await gate.promise;
      await nextTurn();
      assert.equal(getRequestContext(), seen.get(key));
      return { _id: key, customer: { _id: users.customer._id } };
    },
  }));
  await Promise.all(['owner', 'customer'].map(async (role, i) => {
    const key = i + id.slice(1);
    const { requestId } = await request('/orders/' + key, 200, {
      role, headers: { 'X-User-Id': 'private-marker', 'X-Role': 'owner' },
    });
    assert.equal(seen.get(key).requestId, requestId);
    assert.deepEqual(seen.get(key).actor, { id: users[role]._id, role });
  }));
  assert.equal(new Set([...seen.values()].map(context => context.requestId)).size, 2);
  assert.equal(getRequestContext(), undefined);
  assert.deepEqual(requestLogFields(), {});
});

test('server failures log the route template and reference once without private fields', async t => {
  const log = t.mock.method(console, 'error', () => {});
  t.mock.method(Order, 'findById', () => ({
    populate() { return this; },
    async lean() { throw Object.assign(new Error('private-marker'), { name: 'private-marker' }); },
  }));
  const { requestId } = await request('/orders/' + id + '?note=private-marker', 500, { role: 'customer' });
  await nextTurn();
  assert.equal(log.mock.callCount(), 1);
  const fields = JSON.parse(log.mock.calls[0].arguments[0]);
  assert.ok(fields.durationMs >= 0);
  assert.equal(new Date(fields.timestamp).toISOString(), fields.timestamp);
  assert.deepEqual(fields, {
    timestamp: fields.timestamp, level: 'error', event: 'API request failed', code: 'INTERNAL_ERROR',
    requestId, role: 'customer', method: 'GET', route: '/api/orders/:id',
    status: 500, durationMs: fields.durationMs,
  });
});

test('public catalog responses never cache a reference, serialization failures get one', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const product = { isAvailable: true, price: 100 };
  t.mock.method(Product, 'findById', () => ({ lean: async () => product }));
  const success = await request('/products/' + id, 200);
  assert.match(success.headers.get('cache-control'), /^public/);
  product.price = Infinity;
  const failure = await request('/products/' + id, 500);
  assert.equal(failure.headers.get('cache-control'), 'no-store');
  await nextTurn();
  const failureLog = JSON.parse(log.mock.calls[0].arguments[0]);
  assert.equal(failureLog.requestId, failure.requestId);
  assert.equal(failureLog.role, 'anonymous');
});

test('deferred receipt and kitchen logs keep the original reference and omit provider data',
  { timeout: 5000 }, async t => {
    const jobs = [];
    t.mock.method(require('../models/Job'), 'insertMany', async rows => jobs.push(...rows));
    const logs = [];
    for (const method of ['log', 'error']) t.mock.method(console, method, (...args) => logs.push(args));
    deliver = async mail => {
      if (mail.to === users.customer.email) throw new Error('private-marker');
      return { messageId: 'private-marker' };
    };
    t.mock.method(Product, 'findById', async () => ({
      _id: id, title: 'Cake', isAvailable: true,
      variants: [{ variantId: 'small', label: 'Small', price: 100, stock: 2 }],
    }));
    t.mock.method(Product, 'updateOne', async () => ({ modifiedCount: 1 }));
    t.mock.method(Order.db, 'transaction', async work => work({}));
    t.mock.method(Order.prototype, 'save', async function () { return this; });
    const { requestId } = await request('/orders', 201, {
      role: 'customer',
      body: JSON.stringify({
        items: [{ productId: id, variantId: 'small', quantity: 1 }],
        fulfillment: { method: 'pickup', deliveryDate: '2099-01-01', timeSlot: 'morning_10_13' },
      }),
    });
    await request('/health', 200);
    const { runJobContext } = require('../middleware/requestContext');
    const { execute } = require('../services/jobHandlers');
    const order = Order.prototype.save.mock.calls[0].this.toObject();
    order.customer = String(order.customer); // The account fixture indexes buyers by hex ID.
    t.mock.method(Order, 'findById', () => ({ lean: async () => order }));
    const alerts = jobs.filter(job => ['ticket', 'receipt'].includes(job.action));
    assert.equal(alerts.length, 2);
    assert.doesNotMatch(JSON.stringify(jobs), /example.test|private-marker/);
    for (const job of alerts) {
      const result = runJobContext(job, () => execute(job, Date.now()));
      if (job.action === 'receipt') await assert.rejects(result);
      else assert.equal(await result, 'done');
    }
    await nextTurn();
    const records = logs.map(([line]) => JSON.parse(line));
    const mail = records.filter(record => record.status === undefined);
    assert.deepEqual(mail.map(record => record.event).sort(), ['Customer receipt failed', 'Kitchen ticket sent']);
    assert.equal(records.filter(record => record.status === 201 && record.requestId === requestId).length, 1);
    for (const { event, level, timestamp, ...fields } of mail) {
      assert.equal(level, event === 'Customer receipt failed' ? 'error' : 'info');
      assert.equal(new Date(timestamp).toISOString(), timestamp);
      assert.deepEqual(fields, { requestId, method: 'POST', role: 'customer', durationMs: fields.durationMs });
    }
    assert.doesNotMatch(JSON.stringify(logs), /private-marker|example\.test/);
  });

test('checkout throttling includes a fresh reference and preserves Retry-After', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  await require('../middleware/rateLimiter').checkoutLimiter.resetKey('127.0.0.1');
  const options = { role: 'customer', body: '{' };
  for (let i = 0; i < 15; i++) await request('/orders', 400, options);
  const limited = await request('/orders', 429, options);
  assert.ok(limited.headers.has('retry-after'));
  await nextTurn();
  const records = warn.mock.calls.map(call => JSON.parse(call.arguments[0]));
  assert.equal(records.length, 16);
  assert.equal(records.at(-1).requestId, limited.requestId);
  assert.equal(records.at(-1).status, 429);
  assert.equal(records.at(-1).level, 'warn');
});

test('a disconnected client only logs its own interrupted request', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const interrupted = Promise.withResolvers();
  t.mock.method(console, 'error', (...args) => interrupted.resolve(args));
  t.mock.method(Product, 'findById', () => ({
    async lean() {
      started.resolve(getRequestContext().requestId);
      await finished.promise;
      return null;
    },
  }));
  const controller = new AbortController();
  const client = fetch(base + '/products/' + id, { signal: controller.signal });
  const requestId = await started.promise;
  try {
    controller.abort();
    await assert.rejects(client, { name: 'AbortError' });
    const [line] = await interrupted.promise;
    const fields = JSON.parse(line);
    assert.equal(fields.event, 'API request interrupted');
    assert.equal(fields.level, 'error');
    assert.equal(fields.requestId, requestId);
    assert.equal(fields.route, '/api/products/:id');
    assert.equal(fields.status, null);
  } finally {
    finished.resolve();
  }
});
