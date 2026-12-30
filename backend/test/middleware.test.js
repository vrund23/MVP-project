const { test, before, after, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { gzipSync } = require('node:zlib');
const { mockAccounts } = require('../test-support/accounts');
const database = require('../config/database');
const { apiLimiter, authLimiter, checkoutLimiter } = require('../middleware/rateLimiter');
const Product = require('../models/Product');
const Order = require('../models/Order');

const origin = 'https://shop.example.test';
const id = '0123456789abcdef01234567';
const malformed = '{"private-marker":';
let base, server, tokens;

before(async () => {
  // Each test file runs in its own Node process. Use a production-style CORS origin.
  process.env.NODE_ENV = 'production';
  process.env.RENDER = 'true';
  process.env.RENDER_SERVICE_TYPE = 'web';
  process.env.FRONTEND_URL = origin + '/';
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  tokens = mockAccounts(mock);
  server = require('../app').listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port + '/api';
});

beforeEach(async () => {
  for (const limiter of [apiLimiter, authLimiter, checkoutLimiter]) await limiter.resetKey('127.0.0.1');
});

after(() => { server?.close(); mock.restoreAll(); });

async function request(path, expected, { role, body, method = body ? 'POST' : 'GET', headers = {} } = {}) {
  const response = await fetch(base + path, {
    method, body,
    headers: {
      ...(role && { Authorization: 'Bearer ' + tokens[role] }),
      ...(body && { 'Content-Type': 'application/json' }),
      ...headers,
    },
  });
  const text = await response.text();
  assert.equal(response.status, expected, method + ' ' + path + ' returned ' + response.status);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.has('x-powered-by'), false);
  if (expected >= 400) {
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(JSON.parse(text).success, false);
    assert.doesNotMatch(text, /private-marker/);
  }
  return response.headers;
}

test('Render quotas follow the client across rotating proxies for API, auth and checkout', async t => {
  const errors = t.mock.method(console, 'error', () => {});
  const first = '192.0.2.10';
  const second = '192.0.2.11';
  async function remaining(path, address, expected, options = {}) {
    const headers = await request(path, expected, { ...options, headers: { 'X-Forwarded-For': address } });
    return Number(headers.get('ratelimit-remaining'));
  }
  for (const [path, status, options, limit] of [
    ['/auth/me', 401, {}, 100],
    ['/auth/login', 400, { body: malformed }, 50],
    ['/orders', 400, { role: 'customer', body: malformed }, 15],
  ]) {
    assert.equal(await remaining(path, first, status, options), limit - 1);
    assert.equal(await remaining(path, second, status, options), limit - 1);
    const forwarded = second + ', ' + first + ', 172.64.1.2, 10.0.1.2';
    assert.equal(await remaining(path, forwarded, status, options), limit - 2);
    assert.equal(await remaining(path, first + ', 2606:4700::1, 10.0.2.3', status, options), limit - 3);
    assert.equal(await remaining(path, second + ', 172.64.1.2, 10.0.1.2', status, options), limit - 2);
  }
  const payment = { role: 'customer', body: malformed };
  for (let i = 0; i < 12; i++) await remaining('/payments/verify', first, 400, payment);
  await remaining('/orders', '198.51.100.1, ' + first + ', 104.16.1.2', 429, payment);
  assert.equal(await remaining('/orders', second, 400, payment), 12);
  assert.equal(errors.mock.callCount(), 0);
});

test('production CORS matches the configured origin, permits non-browser clients and keeps preflight free', async () => {
  for (const site of ['http://localhost:3000', 'http://localhost:5173', 'null', origin + '.invalid']) {
    const denied = await request('/health', 403, { headers: { Origin: site } });
    assert.equal(denied.has('access-control-allow-origin'), false);
  }
  const preflight = await request('/orders', 204, {
    method: 'OPTIONS', headers: {
      Origin: origin, 'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization,content-type',
    },
  });
  assert.equal(preflight.get('access-control-allow-origin'), origin);
  assert.equal(preflight.has('ratelimit-remaining'), false);
  const direct = await request('/auth/me', 200, { role: 'customer' });
  assert.equal(direct.get('ratelimit-remaining'), '99');
  assert.equal(direct.has('access-control-allow-origin'), false);
});

test('access checks, route selection and upload type checks precede JSON parsing', async () => {
  const headers = await request('/orders', 401, { body: malformed });
  assert.match(headers.get('www-authenticate'), /^Bearer/);
  assert.equal(headers.get('ratelimit-remaining'), '99');
  await request('/products', 403, { role: 'customer', body: malformed });
  await request('/orders/' + id + '/status', 403, { role: 'customer', method: 'PUT', body: malformed });
  await request('/upload/single', 415, { role: 'owner', body: malformed });
  await request('/missing', 404, { body: malformed });
  const wrongMethod = await request('/health', 405, { body: malformed });
  assert.match(wrongMethod.get('allow'), /GET/);
});

test('malformed and oversized requests count toward the matching quotas', async () => {
  const bad = await request('/auth/login', 400, { body: malformed });
  assert.equal(bad.get('ratelimit-remaining'), '49');
  const oversized = await request('/auth/register', 413, {
    body: gzipSync(JSON.stringify({ name: 'a'.repeat(10240) })),
    headers: { 'Content-Encoding': 'gzip' },
  });
  assert.equal(oversized.get('ratelimit-remaining'), '48');
  for (let i = 0; i < 15; i++) {
    await request(i % 2 ? '/payments/verify' : '/orders', 400, { role: 'customer', body: malformed });
  }
  const blocked = await request('/orders', 429, { role: 'customer', body: malformed, headers: { Origin: origin } });
  assert.ok(Number(blocked.get('retry-after')) > 0);
  assert.match(blocked.get('access-control-expose-headers'), /retry-after/i);
  const profile = await request('/auth/me', 200, { role: 'customer' });
  assert.equal(profile.get('ratelimit-remaining'), '81');
});

test('health probes neither consume nor depend on the general API quota', async t => {
  t.mock.method(database, 'databaseReady', async () => true);
  async function probes() {
    for (const path of ['/health', '/ready']) {
      for (const method of ['GET', 'HEAD']) {
        const headers = await request(path, 200, { method });
        assert.equal(headers.has('ratelimit-remaining'), false);
        assert.equal(headers.get('cache-control'), 'no-store');
      }
    }
  }
  await probes();
  for (let i = 0; i < 100; i++) await request('/auth/me', 200, { role: 'customer' });
  const limited = await request('/auth/login', 429, { body: malformed });
  assert.equal(limited.get('ratelimit-limit'), '100');
  assert.ok(Number(limited.get('retry-after')) > 0);
  await probes();
  await request('/ready/other', 429);
  await request('/health', 429, { method: 'POST' });
});

test('overlapping readiness probes share one check and recover after a failed check', async t => {
  const pending = Promise.withResolvers();
  const check = t.mock.method(database, 'databaseReady', async () => pending.promise);
  let arrivals = 0;
  function onRequest() {
    if (++arrivals === 2) pending.reject(new Error('private-marker'));
  }
  server.on('request', onRequest);
  t.after(() => server.off('request', onRequest));
  await Promise.all([request('/ready', 503), request('/ready', 503)]);
  assert.equal(check.mock.callCount(), 1);
  check.mock.mockImplementation(async () => true);
  await request('/ready', 200);
  assert.equal(check.mock.callCount(), 2);
  await request('/ready?x=1&x=2', 400);
  assert.equal(check.mock.callCount(), 2);
});

test('empty compressed JSON cannot trigger an operation with optional fields', async t => {
  const lookup = t.mock.method(Order, 'findById', async () => null);
  await request('/orders/' + id + '/cancel', 400, {
    method: 'PUT', role: 'customer', body: gzipSync(''), headers: { 'Content-Encoding': 'gzip' },
  });
  assert.equal(lookup.mock.callCount(), 0);
  // An explicit JSON object is still valid when the reason is optional.
  await request('/orders/' + id + '/cancel', 404, {
    method: 'PUT', role: 'customer', body: gzipSync('{}'), headers: { 'Content-Encoding': 'gzip' },
  });
  assert.equal(lookup.mock.callCount(), 1);
});

test('invalid query fields are rejected instead of silently removing a filter', async t => {
  const find = t.mock.method(Product, 'find', () => ({
    select() { return this; }, sort() { return this; }, lean: async () => [],
  }));
  for (const query of ['category.name=cakes', '%24category=cakes', 'category%5B%5D=cakes',
    'constructor=x', '__proto__=x', 'sort=name&sort=price']) {
    await request('/products?' + query, 400);
  }
  assert.equal(find.mock.callCount(), 0);
  await request('/products?search=Dr.%20A%20%26%20B', 200);
  assert.equal(find.mock.callCount(), 1);
});

test('public catalog responses vary by origin and encoding without sharing per-client counters', async t => {
  const product = { _id: id, isAvailable: true, description: 'Cake '.repeat(500) };
  t.mock.method(Product, 'find', () => ({
    select() { return this; }, sort() { return this; }, lean: async () => [product],
  }));
  t.mock.method(Product, 'findById', () => ({ lean: async () => product }));
  for (const path of ['/products', '/products/' + id]) {
    const headers = await request(path, 200, { headers: { Origin: origin, 'Accept-Encoding': 'gzip' } });
    assert.equal(headers.get('access-control-allow-origin'), origin);
    assert.match(headers.get('cache-control'), /public/);
    assert.match(headers.get('vary'), /origin/i);
    assert.match(headers.get('vary'), /accept-encoding/i);
    assert.equal(headers.get('content-encoding'), 'gzip');
    assert.equal(headers.has('ratelimit-remaining'), false);
    assert.equal(headers.has('ratelimit-reset'), false);
  }
  const check = await request('/auth/me', 200, { role: 'customer' });
  assert.equal(check.get('ratelimit-remaining'), '97');
});
