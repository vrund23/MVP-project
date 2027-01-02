'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { TOTP } = require('otpauth');
const { testDatabase } = require('../test-support/database');
const User = require('../models/User');
const Session = require('../models/Session');
const secret = () => randomBytes(32).toString('hex');

test('browser sessions and owner verification on a disposable replica set', async t => {
  await testDatabase(t);
  const origin = 'https://shop.example.test';
  Object.assign(process.env, { NODE_ENV: 'production', FRONTEND_URL: origin,
    JWT_SECRET: secret(), OWNER_REGISTER_SECRET: secret(), MFA_ENCRYPTION_KEY: secret() });
  await Promise.all([User.init(), Session.init()]);
  const server = require('../app').listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/api/auth/';
  async function call(path, { body, token, cookie, csrf, from = origin, method, headers } = {}, expected = 200) {
    const response = await fetch(base + path, {
      method: method || (body ? 'POST' : 'GET'),
      headers: { ...(body && { 'Content-Type': 'application/json' }),
        ...(from && { Origin: from }), ...(cookie && { Cookie: cookie }),
        ...(csrf && { 'X-CSRF-Token': csrf }), ...(token && { Authorization: 'Bearer ' + token }), ...headers },
      body: body && JSON.stringify(body),
    });
    if (expected) assert.equal(response.status, expected, path);
    assert.match(response.headers.get('cache-control'), /no-store/);
    const data = response.status === 204 ? {} : await response.json();
    return { ...data, status: response.status, headers: response.headers,
      cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  const login = { email: 'buyer@example.test', password: secret() };
  const buyer = await call('register', { body: { ...login, name: 'Buyer' } }, 201);
  assert.deepEqual(buyer.user.capabilities, { onlinePayments: false, transactionalEmail: false });
  assert.deepEqual((await call('me', buyer)).user.capabilities, buyer.user.capabilities);
  const proof = async cookie => ({ cookie, csrf: (await call('csrf', { cookie })).csrf, body: {} });

  await t.test('only the storefront can preflight credentialed session requests', async () => {
    const headers = {
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type,x-csrf-token',
    };
    const preflight = await call('refresh', { method: 'OPTIONS', headers }, 204);
    assert.match(preflight.headers.get('access-control-allow-headers'), /x-csrf-token/i);
    assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
    assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');
    assert.match(preflight.headers.get('vary'), /\borigin\b/i);
    for (const from of ['null', origin + '.invalid', 'http://shop.example.test']) {
      const denied = await call('refresh', { method: 'OPTIONS', headers, from }, 403);
      assert.equal(denied.headers.has('access-control-allow-origin'), false);
      assert.equal(denied.headers.has('access-control-allow-credentials'), false);
      const blocked = await call('csrf', { cookie: buyer.cookie, from }, 403);
      assert.equal(blocked.csrf, undefined);
    }
    await call('csrf', {}, 401);
  });

  await t.test('host-only cookie, CSRF and atomic single-use rotation', async () => {
    const header = buyer.headers.get('set-cookie');
    assert.match(header, /^__Host-mcc_refresh=/);
    for (const flag of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/']) assert.ok(header.includes(flag));
    assert.doesNotMatch(header, /Domain=/);
    assert.equal(buyer.expiresIn, 900);
    const stored = await Session.collection.findOne({});
    assert.ok(stored.refreshHash && !JSON.stringify(stored).includes(buyer.cookie.split('=')[1]));
    await call('me', { cookie: buyer.cookie }, 401);
    const request = await proof(buyer.cookie);
    await call('refresh', { ...request, from: 'https://untrusted.example' }, 403);
    await call('refresh', { ...request, from: '' }, 403);
    await call('refresh', { ...request, csrf: '' }, 403);
    await call('logout', { ...request, csrf: secret() }, 403);
    const attempts = await Promise.all([call('refresh', request, null), call('refresh', request, null)]);
    assert.deepEqual(attempts.map(r => r.status).sort(), [200, 401]);
    const rotated = attempts.find(r => r.status === 200);
    assert.notEqual(rotated.cookie, buyer.cookie);
    await call('refresh', request, 401);
    await call('refresh', { ...request, cookie: rotated.cookie }, 403);
    await call('me', rotated);
    await call('logout', await proof(rotated.cookie), 204);
    await call('me', rotated, 401);
    await call('me', buyer, 401);
  });

  await t.test('logout everywhere is bound to the current device and password changes end sessions', async () => {
    const first = await call('login', { body: login });
    const second = await call('login', { body: login });
    const request = await proof(first.cookie);
    const other = await proof(second.cookie);
    for (const path of ['refresh', 'logout', 'logout-all']) {
      const input = { ...request, token: first.token };
      await call(path, { ...input, csrf: other.csrf }, 403);
      await call(path, { ...input, csrf: '' }, 403);
      await call(path, { ...input, from: '' }, 403);
    }
    // Rejected requests must leave both devices signed in.
    await call('me', first);
    await call('me', second);
    await call('logout-all', { ...request, token: second.token }, 401);
    await call('logout-all', { ...request, token: first.token }, 204);
    await call('me', second, 401);
    await call('refresh', await proof(second.cookie), 401);
    const third = await call('login', { body: login });
    const saved = await User.findById(third.user.id);
    saved.password = secret();
    await saved.save();
    await call('me', third, 401);
    await call('refresh', await proof(third.cookie), 401);
  });

  await t.test('absolute deadline is enforced even before TTL cleanup', async () => {
    const session = await call('register', { body: { name: 'New', email: 'new@example.test', password: secret() } }, 201);
    await Session.updateOne({ _id: session.sessionId }, { deadline: new Date(0) });
    await call('me', session, 401);
    await call('refresh', await proof(session.cookie), 401);
  });

  const credentials = { email: 'kitchen@example.test', password: secret() };
  const setup = await call('register', { body: { ...credentials, name: 'Owner', role: 'owner',
    ownerPasscode: process.env.OWNER_REGISTER_SECRET } }, 201);
  assert.equal(setup.token, undefined);
  assert.equal(setup.cookie, undefined);
  const begin = () => call('login', { body: credentials });
  const verify = (step, code, status) => call('mfa', { body: { challengeId: step.challengeId, code } }, status);
  const passcode = await begin();
  assert.equal(passcode.needsPasscode, true);
  assert.equal(passcode.setupKey, undefined);
  const enrollment = await call('login', { body: { ...credentials, ownerPasscode: process.env.OWNER_REGISTER_SECRET } });
  await t.test('pending enrollment protects the setup key, challenge and credentials in MongoDB', async () => {
    const raw = await User.collection.findOne({ role: 'owner' });
    assert.ok(raw.challenge.pending && raw.challenge.hash);
    assert.match(raw.password, /^\$2[aby]\$/);
    const stored = JSON.stringify(raw);
    for (const value of [credentials.password, enrollment.challengeId, enrollment.setupKey,
      process.env.MFA_ENCRYPTION_KEY, process.env.OWNER_REGISTER_SECRET]) {
      assert.ok(!stored.includes(value), 'Enrollment data stored in plaintext');
    }
  });
  const totp = new TOTP({ secret: enrollment.setupKey });
  const code = totp.generate();
  await verify(setup, code, 401);
  const owner = await verify(enrollment, code);
  assert.equal(owner.expiresIn, 600);
  assert.equal(owner.recoveryCodes.length, 8);
  await call('me', owner);
  delete process.env.OWNER_REGISTER_SECRET;

  await t.test('encrypted authenticator, replay prevention, single-use recovery and idle expiry', async () => {
    const raw = await User.collection.findOne({ role: 'owner' });
    assert.ok(raw.mfaSecret && !JSON.stringify(raw).includes(enrollment.setupKey));
    assert.equal(raw.recoveryHashes.length, 8);
    assert.ok(owner.recoveryCodes.every(value => !JSON.stringify(raw).includes(value)));
    assert.ok(!raw.challenge);
    const step = await begin();
    assert.equal(step.token, undefined);
    assert.equal(step.setupKey, undefined);
    await verify(step, code, 401);
    const recovered = await verify(step, owner.recoveryCodes[0]);
    assert.equal(recovered.recoveryCodes, undefined);
    await verify(step, owner.recoveryCodes[1], 401);
    await verify(await begin(), owner.recoveryCodes[0], 401);
    const fresh = await begin();
    await verify(fresh, totp.generate({ timestamp: Date.now() + 30000 }));
    const record = await Session.findById(owner.sessionId);
    assert.ok(record.expiresAt - Date.now() <= 30 * 60_000);
    await Session.updateOne({ _id: owner.sessionId }, { expiresAt: new Date(0) });
    await call('me', owner, 401);
    await call('refresh', await proof(owner.cookie), 401);
  });

  await t.test('expiry, attempt limit and tampered secrets fail closed', async () => {
    const step = await begin();
    for (let i = 0; i < 5; i++) await verify(step, 'a'.repeat(32), 401);
    await verify(step, owner.recoveryCodes[1], 401);
    const pending = await begin();
    const user = await User.findOne({ role: 'owner' });
    user.password = credentials.password = secret();
    await user.save();
    await verify(pending, owner.recoveryCodes[1], 401);
    const later = await begin();
    await User.updateOne({ role: 'owner' }, { 'challenge.until': new Date(0) });
    await verify(later, owner.recoveryCodes[1], 401);
    await User.updateOne({ role: 'owner' }, { mfaSecret: 'bad' });
    const error = await verify(await begin(), '123456', 500);
    assert.doesNotMatch(error.message, /crypto|cipher|auth tag|decrypt/i);
  });
});
