const { TOTP } = require('otpauth');
const assert = require('node:assert/strict');

module.exports = async function enroll(base, registration) {
  assert.equal(registration.token, undefined);
  assert.ok(registration.setupKey);
  const code = new TOTP({ secret: registration.setupKey }).generate();
  const response = await fetch(base + '/auth/mfa', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ challengeId: registration.challengeId, code }),
  });
  assert.equal(response.status, 200);
  return { ...registration, ...await response.json() };
};
