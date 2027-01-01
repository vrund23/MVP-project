'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { setImmediate: nextTurn } = require('node:timers/promises');
const User = require('../models/User');
const logger = require('../logger');
const { serverConfig } = require('../config/environment');

let server, base;
before(async () => {
  process.env.JWT_SECRET = randomUUID();
  server = require('../app').listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port + '/api';
});
after(() => server?.close());

function capture(t) {
  const calls = [];
  for (const [method, level] of [['log', 'info'], ['warn', 'warn'], ['error', 'error']]) {
    t.mock.method(console, method, (...args) => calls.push({ level, args }));
  }
  return () => calls.map(({ level, args }) => {
    assert.equal(args.length, 1);
    assert.doesNotMatch(args[0], /[\r\n]|private-marker|example\.test|127\.0\.0\.1|192\.0\.2\.10/);
    const record = JSON.parse(args[0]);
    assert.equal(record.level, level);
    assert.equal(new Date(record.timestamp).toISOString(), record.timestamp);
    return record;
  });
}

test('proxy diagnostics use a safe code and keep the original request reference', async t => {
  const records = capture(t);
  // The rate limiter validates proxy settings on its first request only.
  const response = await fetch(base + '/auth/me', { headers: { 'X-Forwarded-For': '192.0.2.10' } });
  await response.text();
  await nextTurn();
  assert.equal(response.status, 401);
  const entries = records();
  assert.equal(entries.length, 2);
  assert.ok(entries.every(row => row.requestId === response.headers.get('x-request-id')));
  assert.equal(entries[0].code, 'ERR_ERL_UNEXPECTED_X_FORWARDED_FOR');
  assert.equal(entries[0].level, 'error');
  assert.equal(entries[1].status, 401);
});

test('one record per response excludes tokens, headers, raw URLs, identifiers and payloads', async t => {
  const records = capture(t);
  const fakeId = 'abcdef0123456789abcdef12';
  const supplied = randomUUID();
  const headers = {
    'X-Request-ID': supplied, 'Idempotency-Key': randomUUID(),
    Authorization: 'Bearer private-marker', Cookie: 'token=private-marker',
  };
  const cases = [
    ['/health?note=private-marker', 200, '/api/health', 'info'],
    ['/orders/' + fakeId, 401, '/api/orders/:id', 'warn'],
    ['/private-marker', 404, null, 'warn'],
    ['/auth/login', 400, '/api/auth/login', 'warn', {
      method: 'POST', body: JSON.stringify({ password: 'private-marker\nsecret' }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    }],
    ['/ready', 503, '/api/ready', 'error'],
  ];
  for (const [path, status, route, level, options] of cases) {
    const res = await fetch(base + path, options ?? { headers });
    await res.text();
    await nextTurn();
    const row = records().at(-1);
    assert.equal(res.status, status);
    assert.equal(row.requestId, res.headers.get('x-request-id'));
    assert.equal(row.route, route);
    assert.equal(row.status, status);
    assert.equal(row.level, level);
    assert.equal(row.role, 'anonymous');
    assert.ok(Number.isInteger(row.durationMs) && row.durationMs >= 0);
  }
  assert.equal(records().length, cases.length);
  for (const value of [fakeId, supplied, headers['Idempotency-Key']]) assert.ok(!JSON.stringify(records()).includes(value));
});

test('only successful sign-in logs the verified role and neither outcome logs credentials', async t => {
  const records = capture(t);
  const id = '1234567890abcdef01234567';
  t.mock.method(require('../models/Session'), 'create', async data => ({ ...data, _id: id }));
  let correct = false;
  t.mock.method(User, 'findOne', () => ({ select: async () => ({
    _id: id, role: 'customer', email: 'buyer@example.test', matchPassword: async () => correct,
  }) }));
  for (correct of [false, true]) {
    const res = await fetch(base + '/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'buyer@example.test', password: 'private-marker', role: 'owner' }),
    });
    const body = await res.json();
    await nextTurn();
    assert.equal(res.status, correct ? 200 : 401);
    assert.equal(records().at(-1).role, correct ? 'customer' : 'anonymous');
    if (correct) assert.ok(body.token && !JSON.stringify(records()).includes(body.token));
  }
  assert.equal(records().length, 2);
  assert.ok(!JSON.stringify(records()).includes(id));
});

test('log thresholds suppress lower levels and reject invalid configuration', t => {
  const records = capture(t);
  t.after(() => logger.setLevel('info'));
  const env = { JWT_SECRET: randomUUID(), MONGODB_URI: 'mongodb://127.0.0.1:27017/fixture' };
  assert.equal(serverConfig(env).logLevel, 'info');
  assert.throws(() => serverConfig({ ...env, LOG_LEVEL: 'private-marker' }), { code: 'INVALID_LOG_LEVEL' });
  for (const level of ['warn', 'error']) {
    logger.setLevel(serverConfig({ ...env, LOG_LEVEL: level }).logLevel);
    logger.info('Skipped');
    logger.warn('Warning');
    logger.error('Failure');
  }
  assert.deepEqual(records().map(record => record.level), ['warn', 'error', 'error']);
});

test('private driver details and arbitrary fields are excluded from diagnostics', t => {
  const records = capture(t);
  const error = Object.assign(new Error('private-marker'), { code: 'private-marker', name: 'private-marker' });
  logger.error('API startup failed', { code: logger.diagnosticCode(error), error,
    body: 'private-marker', stack: error.stack, uri: 'private-marker', customerId: 'private-marker' });
  assert.equal(records()[0].code, 'UNEXPECTED_ERROR');
  assert.equal(logger.diagnosticCode({ code: 'EADDRINUSE' }), 'EADDRINUSE');
  assert.equal(logger.diagnosticCode({ code: 11000 }), 'DUPLICATE_KEY');
});

test('a failing log sink does not change a successful response', async t => {
  const sink = t.mock.method(console, 'log', () => { throw new Error('fixture'); });
  const res = await fetch(base + '/health');
  assert.equal((await res.json()).status, 'healthy');
  await nextTurn();
  assert.equal(sink.mock.callCount(), 1);
});

test('unmatched routes log only a fixed category, never the requested URL', async t => {
  const records = capture(t);
  for (const [path, code] of [
    ['/api/private-marker', 'UNKNOWN_API_ROUTE'],
    ['/favicon.ico', 'MISSING_FAVICON'],
    ['/apiary/private-marker', 'UNKNOWN_WEB_ROUTE'],
  ]) {
    const response = await fetch(new URL(path + '?token=private-marker', base));
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { success: false, message: 'Endpoint not found.' });
    await nextTurn();
    assert.equal(records().at(-1).code, code);
  }
  assert.doesNotMatch(JSON.stringify(records()), /private-marker/);
});
