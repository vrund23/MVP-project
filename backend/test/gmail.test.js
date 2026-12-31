'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mailConfig } = require('../config/environment');
const transport = require('../services/gmailTransport');
const env = {
  EMAIL_PROVIDER: 'gmail', EMAIL_USER: 'shop@gmail.com', GMAIL_CLIENT_ID: 'fixture',
  GMAIL_CLIENT_SECRET: 'private-secret', GMAIL_REFRESH_TOKEN: 'private-refresh',
};

test('Gmail uses only the authorized sender and requires all OAuth settings', () => {
  const mail = mailConfig({ ...env, EMAIL_FROM: 'other@example.test' });
  assert.equal(mail.from, env.EMAIL_USER);
  assert.equal(mail.kitchen, env.EMAIL_USER);
  for (const key of Object.keys(env).filter(key => key.startsWith('GMAIL_'))) {
    assert.equal(mailConfig({ ...env, [key]: '', EMAIL_PASS: 'fixture' }), null);
  }
  assert.throws(() => mailConfig({ ...env, KITCHEN_NOTIFICATION_EMAIL: 'invalid' }));
});

test('Gmail sends four independent MIME messages over HTTPS and shares authorization', async t => {
  Object.assign(process.env, env, { KITCHEN_NOTIFICATION_EMAIL: 'kitchen@example.test' });
  const api = t.mock.method(globalThis, 'fetch', async url => url.includes('oauth2.')
    ? Response.json({ access_token: 'private-access', expires_in: 3600 }) : Response.json({ id: 'fixture' }));
  const mail = require('../services/emailService');
  const order = { _id: '123456789abcdef012345678', items: [], payment: { method: 'cod', status: 'pending' },
    fulfillment: { method: 'pickup', timeSlot: 'morning_10_13' }, orderStatus: 'confirmed' };
  const buyer = 'buyer@example.test';
  await Promise.all([mail.sendCustomerOrderReceipt(buyer, order), mail.sendKitchenOrderAlert(order)]);
  await mail.sendStatusUpdateEmail(buyer, order);
  await mail.sendCancellationEmail(buyer, order);
  assert.equal(api.mock.callCount(), 5);
  const [auth, ...messages] = api.mock.calls.map(call => call.arguments);
  assert.equal(auth[0], 'https://oauth2.googleapis.com/token');
  assert.equal(auth[1].body.get('refresh_token'), env.GMAIL_REFRESH_TOKEN);
  const recipients = messages.map(([url, options]) => {
    assert.equal(url, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
    assert.equal(options.headers.Authorization, 'Bearer private-access');
    assert.equal(options.redirect, 'error');
    const raw = Buffer.from(JSON.parse(options.body).raw, 'base64url').toString();
    assert.match(raw, /From: shop@gmail.com/);
    assert.doesNotMatch(raw, /private-/);
    return raw.match(/^To: (.+)$/m)[1];
  });
  assert.deepEqual(recipients.sort(), [buyer, buyer, buyer, 'kitchen@example.test']);
});

test('failed refresh can recover, rejected delivery is never automatically repeated', async t => {
  const api = t.mock.method(globalThis, 'fetch', async () => new Response('private-marker', { status: 403 }));
  const client = transport(mailConfig(env).gmail);
  const message = { from: env.EMAIL_USER, to: 'buyer@example.test', subject: 'Test', html: 'Fixture' };
  await assert.rejects(client.sendMail(message), /Gmail request failed/);
  api.mock.mockImplementationOnce(async () => Response.json({ access_token: 'fixture', expires_in: 3600 }));
  await assert.rejects(client.sendMail(message), /Gmail request failed/);
  assert.equal(api.mock.callCount(), 3);
});

test('an ambiguous Gmail submission is held for review while a clear rejection can retry', async t => {
  const client = transport(mailConfig(env).gmail);
  const message = { from: env.EMAIL_USER, to: 'buyer@example.test', subject: 'Test', html: 'Fixture' };
  const api = t.mock.method(globalThis, 'fetch', async () => { throw new Error('private-marker'); });
  api.mock.mockImplementationOnce(async () => Response.json({ access_token: 'fixture', expires_in: 3600 }));
  await assert.rejects(client.sendMail(message), { uncertain: true });
  api.mock.mockImplementationOnce(async () => new Response(null, { status: 429 }));
  await assert.rejects(client.sendMail(message), { uncertain: false });
  assert.equal(api.mock.callCount(), 3);
});
