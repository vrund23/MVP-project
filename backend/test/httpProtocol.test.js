const { test, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { mockAccounts, users } = require('../test-support/accounts');
const mongoose = require('mongoose');
const Product = require('../models/Product');
const User = require('../models/User');

let server, base, owner, customer, other;
const previousSecret = process.env.JWT_SECRET;

before(async () => {
  // Exercise the local CORS defaults even when the test runner uses production settings.
  process.env.NODE_ENV = 'development';
  delete process.env.FRONTEND_URL;
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  ({ owner, customer, other } = mockAccounts(mock));
  const app = require('../app');
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}/api`;
});

after(() => {
  server?.close();
  mock.restoreAll();
  if (previousSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousSecret;
});

async function request(path, status, options = {}) {
  const res = await fetch(base + path, { redirect: 'error', ...options });
  const text = await res.text();
  assert.equal(res.status, status, `${options.method || 'GET'} ${path}`);
  if (options.method === 'HEAD' || status === 204) {
    assert.equal(text, '');
  } else {
    assert.match(res.headers.get('content-type'), /^application\/json\b/i);
    if (status >= 400) assert.equal(JSON.parse(text).success, false);
  }
  return { headers: res.headers, text };
}

test('health supports GET and bodyless HEAD', async () => {
  const { text } = await request('/health', 200);
  assert.equal(JSON.parse(text).status, 'healthy');
  await request('/health', 200, { method: 'HEAD' });
});

test('readiness fails closed without MongoDB while liveness remains available', async () => {
  const { headers, text } = await request('/ready', 503);
  assert.deepEqual(JSON.parse(text), { success: false, status: 'unavailable' });
  assert.equal(headers.get('cache-control'), 'no-store');
  await request('/ready', 503, { method: 'HEAD' });
  await request('/health', 200);
});

test('database outages are private 503 errors, without replaying an uncertain checkout', async t => {
  const find = t.mock.method(Product, 'find', () => {
    throw new mongoose.mongo.MongoNetworkError('database-private-marker');
  });
  const outage = await request('/products', 503);
  assert.equal(find.mock.callCount(), 1);
  assert.equal(outage.headers.get('cache-control'), 'no-store');
  assert.doesNotMatch(outage.text, /database-private-marker|checkout/);

  const checkout = t.mock.method(require('../services/orderService'), 'createOrder', async () => {
    throw new mongoose.Error.MongooseServerSelectionError('database-private-marker');
  });
  const response = await request('/orders', 503, {
    method: 'POST', headers: { Authorization: `Bearer ${customer}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(checkout.mock.callCount(), 1);
  assert.doesNotMatch(response.text, /database-private-marker/);
  assert.match(response.text, /check your orders/i);
});

test('unknown paths return 404 without echoing query data', async () => {
  const { text } = await request('/missing?token=private-marker', 404);
  assert.doesNotMatch(text, /private-marker/);
});

test('OPTIONS and 405 agree on the methods and patch format for each resource', async () => {
  for (const [path, methods, unsupported = 'PATCH'] of [
    ['/ready', ['GET', 'HEAD', 'OPTIONS']],
    ['/products/123', ['GET', 'HEAD', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'], 'POST'],
    ['/products/owner/catalog/123', ['GET', 'HEAD', 'OPTIONS']],
    ['/orders/123', ['GET', 'HEAD', 'PATCH', 'OPTIONS'], 'POST'],
    ['/orders/my-orders', ['GET', 'HEAD', 'OPTIONS']],
    ['/orders/123/cancellation', ['PUT', 'OPTIONS']],
    ['/orders/123/status', ['PUT', 'OPTIONS']],
    ['/payments/verify', ['POST', 'OPTIONS']],
    ['/upload/single', ['POST', 'DELETE', 'OPTIONS']],
    ['/upload/multiple', ['POST', 'DELETE', 'OPTIONS']],
    ['/upload/asset', ['DELETE', 'OPTIONS']],
  ]) {
    const denied = await request(path, 405, {
      method: unsupported, headers: { Authorization: `Bearer ${owner}` },
    });
    const options = await request(path, 204, { method: 'OPTIONS' });
    for (const { headers } of [denied, options]) {
      assert.deepEqual(headers.get('allow')?.split(/,\s*/).sort(), methods.sort(), path);
      assert.equal(headers.get('accept-patch'), methods.includes('PATCH') ? 'application/json' : null);
    }
    assert.equal(options.headers.has('ratelimit-remaining'), false);
  }
  await request('/missing', 404, { method: 'OPTIONS' });
});

test('PATCH preflight grants only the target resource methods and exposes navigation headers', async () => {
  const origin = 'http://localhost:5173';
  for (const path of ['/products/123', '/orders/123', '/orders/my-orders']) {
    const { headers } = await request(path, 204, {
      method: 'OPTIONS',
      headers: { Origin: origin, 'Access-Control-Request-Method': 'PATCH',
        'Access-Control-Request-Headers': 'authorization,content-type' },
    });
    const methods = headers.get('access-control-allow-methods');
    assert.equal(methods, headers.get('allow'));
    assert.equal(methods.split(/,\s*/).includes('PATCH'), path !== '/orders/my-orders');
    assert.equal(headers.get('access-control-allow-origin'), origin);
    assert.match(headers.get('access-control-allow-headers'), /authorization/i);
  }
  const { headers } = await request('/health', 200, { headers: { Origin: origin } });
  const exposed = headers.get('access-control-expose-headers').toLowerCase().split(/,\s*/);
  for (const field of ['allow', 'accept-patch', 'location', 'link', 'retry-after', 'x-request-id']) {
    assert.ok(exposed.includes(field), field);
  }
});

test('PATCH authenticates and authorizes before parsing, then requires a JSON object', async () => {
  for (const path of ['/products/123', '/orders/123']) {
    for (const [token, body, type, expected] of [
      [null, '{', 'application/json', 401],
      [customer, '{', 'application/json', 403],
      [owner, '{}', 'text/plain', 415],
      [owner, '{', 'application/json', 400],
      [owner, '[]', 'application/json', 400],
      [owner, '{}', 'application/json', 400],
    ]) {
      await request(path, expected, {
        method: 'PATCH', body,
        headers: { 'Content-Type': type, ...(token && { Authorization: 'Bearer ' + token }) },
      });
    }
  }
});

test('checkout preflight permits the idempotency header from the storefront', async () => {
  const { headers } = await request('/orders', 204, {
    method: 'OPTIONS',
    headers: {
      Origin: 'http://localhost:5173',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization,content-type,idempotency-key',
    },
  });
  assert.match(headers.get('access-control-allow-methods'), /\bPOST\b/);
  assert.match(headers.get('access-control-allow-headers'), /\bidempotency-key\b/i);
});

test('browser preflight succeeds before authentication and disallowed origins are refused', async () => {
  const origin = 'http://localhost:5173';
  const { headers } = await request('/orders/123/status', 204, {
    method: 'OPTIONS',
    headers: {
      Origin: origin,
      'Access-Control-Request-Method': 'PUT',
      'Access-Control-Request-Headers': 'authorization,content-type',
    },
  });
  assert.equal(headers.get('access-control-allow-origin'), origin);
  assert.match(headers.get('access-control-allow-methods'), /\bPUT\b/);
  assert.match(headers.get('access-control-allow-headers'), /\bauthorization\b/i);
  const denied = await request('/health', 403, { headers: { Origin: 'https://other.invalid' } });
  assert.equal(denied.headers.get('access-control-allow-origin'), null);
});

test('protected requests return a Bearer challenge', async () => {
  const { headers } = await request('/orders/my-orders', 401);
  assert.match(headers.get('www-authenticate'), /^Bearer\b/i);
});

test('login rejects malformed, oversized, unsupported and empty bodies before querying users', async (t) => {
  const lookup = t.mock.method(User, 'findOne', () => null);
  for (const [status, type, body] of [
    [400, 'application/json', '{"email":'],
    [413, 'application/json', JSON.stringify({ email: 'a'.repeat(10240) })],
    [415, 'text/plain', '{}'],
    [400, 'application/json', ''],
  ]) {
    await request('/auth/login', status, { method: 'POST', headers: { 'Content-Type': type }, body });
  }
  assert.equal(lookup.mock.callCount(), 0);
});

test('only successful public catalog reads are cached and database errors stay private', async (t) => {
  const find = t.mock.method(Product, 'find', () => ({
    select() { return this; },
    sort() { return this; },
    lean: async () => [],
  }));
  const ok = await request('/products', 200);
  assert.match(ok.headers.get('cache-control'), /\bpublic\b/);
  assert.match(ok.headers.get('cache-control'), /no-cache/);
  assert.match(ok.headers.get('cache-control'), /must-revalidate/);
  assert.ok(ok.headers.get('etag'));
  find.mock.mockImplementation(() => { throw new Error('private-db-marker'); });
  const error = await request('/products', 500);
  assert.match(error.headers.get('cache-control'), /\bno-store\b/);
  assert.doesNotMatch(error.text, /private-db-marker/);
});

test('profile retains _id, adds id, and omits private fields', async (t) => {
  t.mock.method(User, 'findById', () => ({
    lean: async () => ({ ...users.owner, password: 'private-marker' }),
  }));
  const { headers, text } = await request('/auth/me', 200, {
    headers: { Authorization: `Bearer ${owner}` },
  });
  const { user } = JSON.parse(text);
  assert.equal(user.id, users.owner._id);
  assert.equal(user._id, user.id);
  assert.equal(user.password, undefined);
  assert.equal(headers.get('cache-control'), 'no-store');
});

test('owner updates retain buyer details and customer cancellations keep the original ID', async (t) => {
  const Order = require('../models/Order');
  const buyer = { _id: users.customer._id, name: 'Test buyer' };
  t.mock.method(Order.db, 'transaction', async callback => callback({}));
  t.mock.method(Order, 'findOneAndUpdate', async (filter, update) => ({
    orderStatus: update.$set.orderStatus, customer: buyer._id, items: [],
    toObject() { return { orderStatus: this.orderStatus, customer: this.customer }; },
  }));
  // Fetch only the buyer fields needed for an owner response. Auth still
  // sees the same accounts, and no handler needs a second order read.
  const reads = t.mock.method(Order, 'findById', async () => ({
    orderStatus: 'placed',
    customer: buyer._id,
    fulfillment: { method: 'pickup' }, payment: { method: 'cod', status: 'pending' },
  }));
  let lookups = 0;
  t.mock.method(User, 'findById', (id, projection) => ({
    async lean() {
      if (projection === 'name email phone') {
        assert.equal(id, buyer._id);
        lookups++;
        return buyer;
      }
      return Object.values(users).find(user => user._id === id);
    },
  }));
  const put = (path, token, data, status) => request('/orders/123/' + path, status, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  await put('status', owner, {}, 400);
  const updated = await put('status', owner, { orderStatus: 'confirmed' }, 200);
  assert.deepEqual(JSON.parse(updated.text).data, { orderStatus: 'confirmed', customer: buyer });
  const cancelled = await put('cancel', owner, { reason: 'Test' }, 200);
  assert.deepEqual(JSON.parse(cancelled.text).data.customer, buyer);
  const mine = await put('cancel', customer, { reason: 'Test' }, 200);
  assert.equal(JSON.parse(mine.text).data.customer, buyer._id);
  const forbidden = await put('cancel', other, { reason: 'Test' }, 403);
  assert.doesNotMatch(forbidden.text, /Test buyer/);
  assert.equal(reads.mock.callCount(), 4);
  assert.equal(lookups, 2);
});

test('ambiguous transaction results direct buyers to their orders without replaying a write', async t => {
  const create = t.mock.method(require('../services/orderService'), 'createOrder');
  const post = () => request('/orders', 503, {
    method: 'POST', headers: { Authorization: `Bearer ${customer}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  for (const label of ['UnknownTransactionCommitResult', 'TransientTransactionError']) {
    const error = new mongoose.mongo.MongoServerError({ message: 'private-db-marker' });
    error.addErrorLabel(label);
    create.mock.mockImplementation(async () => { throw error; });
    const { headers, text } = await post();
    assert.equal(headers.get('cache-control'), 'no-store');
    assert.ok(headers.get('x-request-id'));
    assert.match(text, /check your orders/i);
    assert.doesNotMatch(text, /private-db-marker/);
  }
  assert.equal(create.mock.callCount(), 2);
});

test('a failed checkout response after saving never suggests blindly submitting again', async t => {
  const create = t.mock.method(require('../services/orderService'), 'createOrder', async () => ({
    order: { _id: 'private-order-marker', total: Infinity },
  }));
  const { headers, text } = await request('/orders', 500, {
    method: 'POST', headers: { Authorization: `Bearer ${customer}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.match(text, /check your orders/i);
  assert.doesNotMatch(text, /private-order-marker|try again later/i);
  assert.equal(headers.get('location'), null);
  assert.equal(headers.get('cache-control'), 'no-store');
  assert.equal(create.mock.callCount(), 1);
});

test('a failure after response headers closes the connection without logging a raw exception', { timeout: 4000 }, async t => {
  const app = require('express')();
  app.set('env', 'production');
  app.use(require('../middleware/requestContext').requestContext);
  const log = t.mock.method(console, 'error', () => {});
  const proceed = Promise.withResolvers();
  app.get('/partial', async (_req, res) => {
    res.write('partial');
    await proceed.promise;
    throw new Error('private-stream-marker');
  });
  app.use(require('../middleware/http').handleError);
  const local = app.listen(0, '127.0.0.1');
  t.after(() => { proceed.resolve(); local.close(); local.closeAllConnections(); });
  await once(local, 'listening');
  const response = await fetch('http://127.0.0.1:' + local.address().port + '/partial');
  proceed.resolve();
  await assert.rejects(response.text());
  await new Promise(resolve => setImmediate(resolve));
  const entries = log.mock.calls.map(call => call.arguments);
  assert.doesNotMatch(JSON.stringify(entries), /private-stream-marker/);
  assert.equal(entries.length, 1);
  const record = JSON.parse(entries[0][0]);
  assert.equal(record.event, 'API request interrupted');
  assert.equal(record.requestId, response.headers.get('x-request-id'));
  assert.equal(record.status, 200);
});

test('platform root probes return liveness without consuming API quota', async () => {
  for (const method of ['GET', 'HEAD']) {
    const res = await fetch(new URL('/', base), { method });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.has('ratelimit-remaining'), false);
    if (method === 'HEAD') assert.equal(await res.text(), '');
    else assert.equal((await res.json()).status, 'healthy');
  }
});
