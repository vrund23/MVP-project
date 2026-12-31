const { test, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const { users, mockAccounts } = require('../test-support/accounts');
const { jwtSecret, ownerRegistrationAllowed, verifyToken } = require('../config/auth');

const secret = () => randomBytes(32).toString('hex');
let server, url, tokens;
before(async () => {
  process.env.JWT_SECRET = secret();
  delete process.env.OWNER_REGISTER_SECRET;
  tokens = mockAccounts(mock);
  server = require('../app').listen(0, '127.0.0.1');
  await once(server, 'listening');
  url = 'http://127.0.0.1:' + server.address().port + '/api';
});
after(() => { server?.close(); mock.restoreAll(); });

test('no default signing key or owner passcode, and shared keys are rejected', () => {
  const original = process.env.JWT_SECRET;
  try {
    delete process.env.JWT_SECRET;
    assert.throws(jwtSecret, /JWT_SECRET/);
    process.env.JWT_SECRET = 'short';
    assert.throws(jwtSecret, /JWT_SECRET/);
    assert.equal(ownerRegistrationAllowed(undefined), false);
    assert.equal(ownerRegistrationAllowed(''), false);
    process.env.OWNER_REGISTER_SECRET = process.env.JWT_SECRET = original;
    assert.equal(ownerRegistrationAllowed(original), false);
    process.env.OWNER_REGISTER_SECRET = secret();
    assert.equal(ownerRegistrationAllowed(secret()), false);
    assert.equal(ownerRegistrationAllowed(process.env.OWNER_REGISTER_SECRET), true);
  } finally {
    process.env.JWT_SECRET = original;
    delete process.env.OWNER_REGISTER_SECRET;
  }
});

test('only signed, expiring sessions for recognized accounts are accepted', async () => {
  const payload = { sid: users.owner._id, id: users.owner._id, role: 'owner' };
  const sign = (claims, options) => jwt.sign(claims, process.env.JWT_SECRET, {
    issuer: 'm-chocolates-api', audience: 'm-chocolates:local', ...options,
  });
  const owner = verifyToken(tokens.owner);
  assert.equal(owner.exp - owner.iat, 600);
  const buyer = verifyToken(tokens.customer);
  assert.equal(buyer.exp - buyer.iat, 900);
  for (const token of [
    sign(payload, { issuer: 'other', expiresIn: 60 }),
    sign(payload, { audience: 'm-chocolates:production', expiresIn: 60 }),
    jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: 60 }),
    sign({ ...payload, role: 'customer' }, { expiresIn: '31d' }),
    sign(payload), sign(payload, { expiresIn: -1 }), sign(payload, { expiresIn: '30d' }),
    sign(payload, { algorithm: 'HS384', expiresIn: 60 }),
    sign({ ...payload, id: 'invalid' }, { expiresIn: 60 }),
    sign({ ...payload, role: 'other' }, { expiresIn: 60 }),
    jwt.sign(payload, secret(), { expiresIn: 60 }), tokens.owner + ' extra',
  ]) {
    const res = await fetch(url + '/orders', { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(res.status, 401);
    assert.match(res.headers.get('www-authenticate'), /invalid_token/);
  }
});

test('deleted accounts and changed roles invalidate sessions', async t => {
  for (const account of [null, { ...users.owner, role: 'customer' }]) {
    const query = t.mock.method(User, 'findById', () => ({ lean: async () => account }));
    const res = await fetch(url + '/orders', { headers: { Authorization: 'Bearer ' + tokens.owner } });
    assert.equal(res.status, 401);
    query.mock.restore();
  }
});

test('invalid roles, disabled owner registration and invalid passwords never create a user', async t => {
  const create = t.mock.method(User, 'create', () => null);
  const lookup = t.mock.method(User, 'findOne', () => null);
  for (const [fields, status] of [
    [{ role: 'admin' }, 400], [{ role: 'owner' }, 403],
    [{ password: 'too-short' }, 400], [{ password: '🎂'.repeat(19) }, 400],
  ]) {
    const res = await fetch(url + '/auth/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Demo', email: 'demo@example.test', password: secret(), ...fields }),
    });
    assert.equal(res.status, status);
  }
  assert.equal(lookup.mock.callCount(), 0);
  assert.equal(create.mock.callCount(), 0);
});
