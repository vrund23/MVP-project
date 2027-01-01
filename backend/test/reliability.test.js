'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Circuit, retryDelay, retryAfter, providerError } = require('../services/reliability');

test('backoff grows exponentially with jitter, honors Retry-After and caps invalid delays', () => {
  const now = Date.parse('2030-01-01T00:00:00Z');
  assert.equal(retryAfter('120', now), 120000);
  assert.equal(retryAfter('Tue, 01 Jan 2030 00:03:00 GMT', now), 180000);
  assert.equal(retryAfter('n/a', now), 0);
  assert.equal(retryAfter('9999999999'), 86400000);
  assert.equal(retryDelay(5, 0, () => 0), 480000);
  assert.equal(retryDelay(1, 180000, () => 0.5), 187500);
  for (let i = 1; i <= 4; i++) {
    const min = 60000 * 2 ** (i - 1);
    const delay = retryDelay(i);
    assert.ok(delay >= min && delay < min * 1.25);
  }
});

test('a breaker admits one recovery probe and ignores stale success from a previous generation', async () => {
  let now = 0;
  const c = new Circuit('Temporarily unavailable', () => now);
  const old = Promise.withResolvers();
  const pending = c.run(() => old.promise);
  const fail = () => { throw new Error('offline'); };
  for (let i = 0; i < 3; i++) await assert.rejects(c.run(fail), /offline/);
  old.resolve();
  await pending;
  await assert.rejects(c.run(fail), { status: 503, retryMs: 30000, deferred: true });
  now += 30000;
  const probe = Promise.withResolvers();
  const first = c.run(() => probe.promise);
  await assert.rejects(c.run(fail), { status: 503, deferred: true });
  probe.reject(new Error('offline'));
  await assert.rejects(first, /offline/);
  now += 30000;
  assert.equal(await c.run(() => 'ok'), 'ok');
  for (let i = 0; i < 4; i++) {
    await assert.rejects(c.run(() => { throw providerError({ statusCode: 400 }, 'Invalid'); }),
      { permanent: true });
  }
  assert.equal(await c.run(() => 'ok'), 'ok');
});

test('Razorpay SDK preserves rate limit hints without leaking response bodies', async () => {
  process.env.RAZORPAY_KEY_ID = 'fixture';
  process.env.RAZORPAY_KEY_SECRET = 'fixture';
  const client = require('../config/razorpay');
  client.api.rq.defaults.adapter = async () => {
    throw { response: { status: 429, headers: { 'retry-after': '125' },
      data: { error: 'private-marker' } } };
  };
  await assert.rejects(client.orders.fetchPayments('order_test'), error => {
    assert.doesNotMatch(JSON.stringify(error), /private-marker/);
    assert.equal(providerError(error, 'busy').retryMs, 125000);
    return true;
  });
});

test('Cloudinary upload breaker stops new streams and preserves a safe error', async t => {
  process.env.CLOUDINARY_CLOUD_NAME = 'fixture';
  process.env.CLOUDINARY_API_KEY = 'fixture';
  process.env.CLOUDINARY_API_SECRET = 'fixture';
  const cloud = require('../config/cloudinary');
  const call = t.mock.method(cloud.uploader, 'upload_stream', () => {
    throw new Error('private-marker');
  });
  const { uploadImages } = require('../services/uploadService');
  for (let i = 0; i < 3; i++) {
    await assert.rejects(uploadImages([Buffer.alloc(1)]), { status: 502 });
  }
  await assert.rejects(uploadImages([Buffer.alloc(1)]), { status: 503, deferred: true });
  assert.equal(call.mock.callCount(), 3);
});
