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

function issueToken(user) {
  return jwt.sign({ id: String(user._id), role: user.role }, jwtSecret(), {
    ...tokenContext(), algorithm: 'HS256', expiresIn: user.role === 'owner' ? '12h' : '30d',
  });
}

function verifyToken(token) {
  const secret = jwtSecret();
  let claims;
  try {
    claims = jwt.verify(token, secret, { ...tokenContext(), algorithms: ['HS256'], maxAge: '30d' });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError) return null;
    throw error;
  }
  if (typeof claims.id !== 'string' || !/^[a-f0-9]{24}$/i.test(claims.id) ||
      !['owner', 'customer'].includes(claims.role) ||
      !Number.isSafeInteger(claims.exp) || !Number.isSafeInteger(claims.iat) ||
      claims.iat > Math.floor(Date.now() / 1000) ||
      claims.exp <= claims.iat || claims.exp - claims.iat > (claims.role === 'owner' ? 12 * 3600 : 30 * 86400)) return null;
  return claims;
}

module.exports = { jwtSecret, ownerRegistrationAllowed, issueToken, verifyToken };
