const jwt = require('jsonwebtoken');
const { timingSafeEqual } = require('node:crypto');
const { jwtSecret, ownerSecret } = require('./environment');

function ownerRegistrationAllowed(input) {
  const secret = ownerSecret();
  if (!secret || typeof input !== 'string' || Buffer.byteLength(input) !== Buffer.byteLength(secret)) return false;
  return timingSafeEqual(Buffer.from(input), Buffer.from(secret));
}

function tokenContext() {
  return { issuer: 'm-chocolates-api', audience: 'm-chocolates:' + (process.env.STORE_ENV || 'local') };
}

const lifetimeSeconds = role => role === 'owner' ? 600 : 900;

function issueToken(user, sid) {
  return jwt.sign({ sid, id: String(user._id), role: user.role }, jwtSecret(), {
    ...tokenContext(), algorithm: 'HS256', expiresIn: lifetimeSeconds(user.role),
  });
}

function verifyToken(token) {
  const secret = jwtSecret();
  let claims;
  try {
    claims = jwt.verify(token, secret, { ...tokenContext(), algorithms: ['HS256'], maxAge: '15m' });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError) return null;
    throw error;
  }
  if (typeof claims.sid !== 'string' || !/^[a-f0-9]{24}$/i.test(claims.sid) ||
      typeof claims.id !== 'string' || !/^[a-f0-9]{24}$/i.test(claims.id) ||
      !['owner', 'customer'].includes(claims.role) ||
      !Number.isSafeInteger(claims.exp) || !Number.isSafeInteger(claims.iat) ||
      claims.iat > Math.floor(Date.now() / 1000) ||
      claims.exp <= claims.iat || claims.exp - claims.iat > lifetimeSeconds(claims.role)) return null;
  return claims;
}

module.exports = { jwtSecret, ownerRegistrationAllowed, issueToken, verifyToken, lifetimeSeconds };
