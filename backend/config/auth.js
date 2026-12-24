const jwt = require('jsonwebtoken');
const { timingSafeEqual } = require('node:crypto');

function jwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret || Buffer.byteLength(secret.trim()) < 32) {
    throw new Error('Set JWT_SECRET to a random secret of at least 32 bytes before starting the API.');
  }
  return secret;
}

function ownerRegistrationAllowed(input) {
  const secret = process.env.OWNER_REGISTER_SECRET;
  if (!secret || Buffer.byteLength(secret.trim()) < 32 || secret === process.env.JWT_SECRET ||
      typeof input !== 'string' || Buffer.byteLength(input) !== Buffer.byteLength(secret)) return false;
  return timingSafeEqual(Buffer.from(input), Buffer.from(secret));
}

function issueToken(user) {
  return jwt.sign({ id: String(user._id), role: user.role }, jwtSecret(), {
    algorithm: 'HS256', expiresIn: user.role === 'owner' ? '12h' : '30d',
  });
}

function verifyToken(token) {
  const secret = jwtSecret();
  let claims;
  try {
    claims = jwt.verify(token, secret, { algorithms: ['HS256'], maxAge: '30d' });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError) return null;
    throw error;
  }
  if (typeof claims.id !== 'string' || !/^[a-f0-9]{24}$/i.test(claims.id) ||
      !['owner', 'customer'].includes(claims.role) ||
      !Number.isSafeInteger(claims.exp) || !Number.isSafeInteger(claims.iat) ||
      claims.iat > Math.floor(Date.now() / 1000) ||
      (claims.role === 'owner' && claims.exp - claims.iat > 12 * 3600)) return null;
  return claims;
}

module.exports = { jwtSecret, ownerRegistrationAllowed, issueToken, verifyToken };
