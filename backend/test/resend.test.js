'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mailConfig } = require('../config/environment');

const settings = {
  EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 'private-marker',
  EMAIL_FROM: 'Shop <shop@example.test>', KITCHEN_NOTIFICATION_EMAIL: 'kitchen@example.test',
};
test('HTTPS email requires explicit addresses and never falls back to SMTP', () => {
  assert.equal(mailConfig({ ...settings, RESEND_API_KEY: '', EMAIL_USER: 'smtp@example.test', EMAIL_PASS: 'fixture' }), null);
  for (const key of ['EMAIL_FROM', 'KITCHEN_NOTIFICATION_EMAIL', 'EMAIL_PROVIDER', 'RESEND_API_KEY']) {
    assert.throws(() => mailConfig({ ...settings, [key]: 'invalid value' }), { code: 'INVALID_' + key });
  }
});

test('all transactional messages use HTTPS with safe handling of failures', async t => {
  Object.assign(process.env, settings);
  const api = t.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'fixture' }));
  const errors = t.mock.method(console, 'error', () => {});
  const smtp = t.mock.method(require('nodemailer'), 'createTransport', () => null);
  const mail = require('../services/emailService');
  const buyer = 'buyer@example.test';
  const order = {
    _id: '123456789abcdef012345678', items: [], payment: { method: 'cod', status: 'pending' },
    fulfillment: { method: 'pickup', timeSlot: 'morning_10_13' }, orderStatus: 'confirmed',
  };
  await mail.sendCustomerOrderReceipt(buyer, order);
  await mail.sendKitchenOrderAlert(order);
  await mail.sendStatusUpdateEmail(buyer, order);
  await mail.sendCancellationEmail(buyer, order);
  assert.equal(errors.mock.callCount(), 0);
  assert.equal(smtp.mock.callCount(), 0);
  assert.deepEqual(api.mock.calls.map(({ arguments: [url, options] }) => {
    assert.equal(url, 'https://api.resend.com/emails');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Authorization, 'Bearer ' + settings.RESEND_API_KEY);
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    const payload = JSON.parse(options.body);
    assert.equal(payload.from, settings.EMAIL_FROM);
    assert.ok(payload.subject && payload.html);
    return payload.to;
  }), [[buyer], [settings.KITCHEN_NOTIFICATION_EMAIL], [buyer], [buyer]]);
  for (const result of [new Response('private-marker', { status: 403 }), Response.json({}), new Error('private-marker')]) {
    api.mock.mockImplementationOnce(async () => {
      if (result instanceof Error) throw result;
      return result;
    });
    assert.equal(await mail.sendCustomerOrderReceipt(buyer, order), false);
  }
  assert.equal(api.mock.callCount(), 7);
  assert.equal(errors.mock.callCount(), 3);
  assert.doesNotMatch(JSON.stringify(errors.mock.calls.map(call => call.arguments)), /private-marker|example.test/);
});
