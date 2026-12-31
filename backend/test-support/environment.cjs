'use strict';

// Preload only in the Node test runner, before any client is constructed.
// Tests supply their own keys and mocks. AUTH_TEST_PORT is the only database input.
const settings = new Set([
  'MFA_ENCRYPTION_KEY', 'STORE_ENV', 'EXPECTED_DB_NAME', 'MONGODB_URI', 'JWT_SECRET', 'OWNER_REGISTER_SECRET', 'FRONTEND_URL',
  'JOB_WORKER', 'KITCHEN_NOTIFICATION_EMAIL', 'RESEND_API_KEY', 'LOG_LEVEL', 'PORT', 'RENDER', 'RENDER_SERVICE_TYPE',
]);
for (const key of Object.keys(process.env)) {
  if (settings.has(key.toUpperCase()) || /^(EMAIL|GMAIL|RAZORPAY|CLOUDINARY)_/i.test(key)) {
    delete process.env[key];
  }
}
process.env.NODE_ENV = 'test';
