'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  loadEnvironment, httpConfig, serverConfig, razorpayConfig, cloudinaryConfig, mailConfig,
} = require('../config/environment');

const secret = () => randomBytes(32).toString('hex');
const required = { JWT_SECRET: secret(), MONGODB_URI: 'mongodb://127.0.0.1:27017/fixture' };

test('the environment file fills gaps and never overwrites host settings, including empty values', t => {
  const dir = mkdtempSync(join(tmpdir(), 'shop-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, '.env');
  const env = { PORT: '8080', OWNER_REGISTER_SECRET: '' };
  loadEnvironment(env, file);
  writeFileSync(file, 'PORT=5001\nOWNER_REGISTER_SECRET=fixture\nEMAIL_FROM="shop@example.test"\n');
  loadEnvironment(env, file);
  assert.deepEqual(env, { PORT: '8080', OWNER_REGISTER_SECRET: '', EMAIL_FROM: 'shop@example.test' });
  assert.throws(() => loadEnvironment(env, dir), { code: 'ENV_FILE_UNREADABLE' });
});

test('HTTP settings reject unknown modes, socket paths and partial or out-of-range ports', () => {
  assert.equal(httpConfig({}).port, 5000);
  assert.equal(httpConfig({ PORT: '0' }).port, 0);
  assert.equal(httpConfig({ PORT: '65535' }).port, 65535);
  assert.throws(() => httpConfig({ NODE_ENV: 'prodution' }), { code: 'INVALID_NODE_ENV' });
  for (const PORT of ['', ' ', '5e3', '50.0', '5000x', '-1', '65536', '/tmp/fixture.sock']) {
    assert.throws(() => httpConfig({ PORT }), { code: 'INVALID_PORT' });
  }
});

test('production accepts one HTTPS storefront origin with no credentials, path or development defaults', () => {
  const production = { NODE_ENV: 'production' };
  assert.throws(() => httpConfig(production), { code: 'MISSING_FRONTEND_URL' });
  for (const FRONTEND_URL of ['http://shop.test', 'https://*.test', 'https://shop.test/path',
    'https://shop.test/..', 'https://shop.test?x', 'https://shop.test#', 'https://shop.test\\path',
    'https://user:private-marker@shop.test', 'https://shop.test:99999']) {
    assert.throws(() => httpConfig({ ...production, FRONTEND_URL }), error =>
      error.code === 'INVALID_FRONTEND_URL' && !error.message.includes('private-marker'));
  }
  const { allowedOrigins } = httpConfig({ ...production, FRONTEND_URL: 'https://SHOP.test:443/' });
  assert.deepEqual([...allowedOrigins], ['https://shop.test']);
  assert.ok(httpConfig({ NODE_ENV: 'test' }).allowedOrigins.has('http://localhost:5173'));
});

test('configuration errors identify settings without disclosing passwords or URIs', () => {
  for (const [overrides, code] of [
    [{ JWT_SECRET: 'private-marker' }, 'INVALID_JWT_SECRET'],
    [{ OWNER_REGISTER_SECRET: 'private-marker' }, 'INVALID_OWNER_REGISTER_SECRET'],
    [{ OWNER_REGISTER_SECRET: required.JWT_SECRET }, 'INVALID_OWNER_REGISTER_SECRET'],
    [{ MONGODB_URI: '' }, 'MISSING_MONGODB_URI'],
    [{ MONGODB_URI: 'https://private-marker' }, 'INVALID_MONGODB_URI'],
    [{ MONGODB_URI: 'mongodb://user:private-marker@localhost:bad/fixture' }, 'INVALID_MONGODB_URI'],
  ]) {
    assert.throws(() => serverConfig({ ...required, ...overrides }), error =>
      error.code === code && !error.stack.includes('private-marker') && !error.stack.includes(required.JWT_SECRET));
  }
  const config = serverConfig({ ...required, OWNER_REGISTER_SECRET: secret(),
    MONGODB_URI: 'mongodb+srv://cluster.example.test/shop' });
  assert.deepEqual(config.disabled, ['online payments', 'catalog uploads', 'transactional email']);
});

test('partial credentials cannot enable providers and complete local fixtures pass without connecting', () => {
  const env = { ...required, RAZORPAY_KEY_ID: 'fixture', CLOUDINARY_CLOUD_NAME: 'fixture',
    CLOUDINARY_API_KEY: 'fixture', EMAIL_USER: 'sender@example.test' };
  assert.equal(razorpayConfig(env), null);
  assert.equal(cloudinaryConfig(env), null);
  assert.equal(mailConfig(env), null);
  const complete = { ...env, RAZORPAY_KEY_SECRET: secret(), CLOUDINARY_API_SECRET: secret(), EMAIL_PASS: secret() };
  for (const RAZORPAY_WEBHOOK_SECRET of [complete.RAZORPAY_KEY_SECRET, required.JWT_SECRET]) {
    assert.throws(() => serverConfig({ ...complete, RAZORPAY_WEBHOOK_SECRET }), { code: 'REUSED_SECRET' });
  }
  for (const RAZORPAY_WEBHOOK_SECRET of [undefined, 'short']) {
    assert.deepEqual(serverConfig({ ...complete, RAZORPAY_WEBHOOK_SECRET }).disabled, ['payment recovery and refund sync']);
  }
  assert.deepEqual(serverConfig({ ...complete, RAZORPAY_WEBHOOK_SECRET: secret() }).disabled, []);
});

test('SMTP chooses TLS by port and accepts single sender and kitchen mailboxes only', () => {
  const env = { EMAIL_USER: 'sender@example.test', EMAIL_PASS: secret() };
  const mail = mailConfig(env);
  assert.equal(mail.from, env.EMAIL_USER);
  assert.equal(mail.kitchen, env.EMAIL_USER);
  assert.deepEqual(mail.transport, { host: 'smtp.gmail.com', port: 587, secure: false, requireTLS: true,
    auth: { user: env.EMAIL_USER, pass: env.EMAIL_PASS } });
  const from = 'M Chocolates & Cakes <sender@example.test>';
  const kitchen = 'kitchen@example.test';
  const tls = mailConfig({ ...env, EMAIL_PORT: '465', EMAIL_FROM: from, KITCHEN_NOTIFICATION_EMAIL: kitchen });
  assert.equal(tls.transport.secure, true);
  assert.equal(tls.transport.requireTLS, false);
  assert.equal(tls.from, from);
  assert.equal(tls.kitchen, kitchen);
  for (const EMAIL_PORT of ['587x', '0', '-1', '65536']) {
    assert.throws(() => mailConfig({ ...env, EMAIL_PORT }), { code: 'INVALID_EMAIL_PORT' });
  }
  for (const [field, value] of [
    ['EMAIL_HOST', 'https://smtp.example.test'], ['EMAIL_USER', 'user'],
    ['EMAIL_FROM', from + '\r\nBcc: another@example.test'],
    ['KITCHEN_NOTIFICATION_EMAIL', 'one@example.test,two@example.test'],
  ]) {
    assert.throws(() => mailConfig({ ...env, [field]: value }), { code: 'INVALID_' + field });
  }
});

test('hosted deployments bind Atlas targets, TLS and payment mode before connecting', () => {
  const password = secret();
  const uri = name => `mongodb+srv://fixture:${password}@cluster.example.mongodb.net/${name}`;
  const live = { ...required, MFA_ENCRYPTION_KEY: secret(), NODE_ENV: 'production', STORE_ENV: 'production',
    FRONTEND_URL: 'https://shop.example.test', EXPECTED_DB_NAME: 'bakery', MONGODB_URI: uri('bakery'),
    RAZORPAY_KEY_ID: 'rzp_live_fixture', RAZORPAY_KEY_SECRET: secret(), RAZORPAY_WEBHOOK_SECRET: secret() };
  const stage = { ...live, STORE_ENV: 'staging', EXPECTED_DB_NAME: 'bakery_staging',
    MONGODB_URI: uri('bakery_staging'), RAZORPAY_KEY_ID: 'rzp_test_fixture' };
  for (const env of [stage, live]) {
    assert.deepEqual([...serverConfig(env).allowedOrigins], [env.FRONTEND_URL]);
    assert.ok(serverConfig({ ...env, RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '',
      RAZORPAY_WEBHOOK_SECRET: '' }).disabled.includes('online payments'));
  }
  for (const [change, code] of [
    [{ MFA_ENCRYPTION_KEY: '' }, 'INVALID_MFA_ENCRYPTION_KEY'],
    [{ MFA_ENCRYPTION_KEY: live.JWT_SECRET }, 'REUSED_SECRET'],
    [{ STORE_ENV: '' }, 'INVALID_STORE_ENV'],
    [{ RENDER: 'true', NODE_ENV: 'development' }, 'REQUIRE_PRODUCTION_NODE_ENV'],
    [{ FRONTEND_URL: 'https://localhost:3000' }, 'INVALID_FRONTEND_URL'],
    [{ EXPECTED_DB_NAME: 'another' }, 'DATABASE_TARGET_MISMATCH'],
    [{ STORE_ENV: 'staging' }, 'DATABASE_TARGET_MISMATCH'],
    [{ ...stage, STORE_ENV: 'production' }, 'DATABASE_TARGET_MISMATCH'],
    [{ MONGODB_URI: uri(''), EXPECTED_DB_NAME: 'test' }, 'DATABASE_TARGET_MISMATCH'],
    [{ RAZORPAY_KEY_ID: stage.RAZORPAY_KEY_ID }, 'PAYMENT_MODE_MISMATCH'],
    [{ ...stage, RAZORPAY_KEY_ID: live.RAZORPAY_KEY_ID }, 'PAYMENT_MODE_MISMATCH'],
    [{ RAZORPAY_WEBHOOK_SECRET: '' }, 'INCOMPLETE_PAYMENT_SETTINGS'],
    [{ GMAIL_REFRESH_TOKEN: live.JWT_SECRET }, 'REUSED_SECRET'],
    [{ NODE_TLS_REJECT_UNAUTHORIZED: '0' }, 'INSECURE_TLS'],
    [{ MONGODB_URI: 'mongodb://127.0.0.1/bakery' }, 'REQUIRE_SECURE_ATLAS'],
    ...['tls=false', 'ssl=false', 'tlsInsecure=true', 'tlsAllowInvalidCertificates=true',
      'tlsAllowInvalidHostnames=true'].map(flag => [{ MONGODB_URI: uri('bakery?' + flag) }, 'REQUIRE_SECURE_ATLAS']),
  ]) {
    assert.throws(() => serverConfig({ ...live, ...change }), err =>
      err.code === code && !err.stack.includes(password), code);
  }
  assert.throws(() => serverConfig({ ...required, RAZORPAY_KEY_ID: live.RAZORPAY_KEY_ID }),
    { code: 'PAYMENT_MODE_MISMATCH' });
});
