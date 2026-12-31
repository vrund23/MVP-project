'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const User = require('../models/User');
const Order = require('../models/Order');
const email = require('../services/emailService');
const { execute } = require('../services/jobHandlers');

const order = { customer: '0123456789abcdef01234567', orderStatus: 'confirmed',
  payment: { method: 'card', status: 'paid' } };

test('a missing, unavailable or malformed buyer does not suppress the kitchen ticket', async t => {
  t.mock.method(Order, 'findById', () => ({ lean: async () => order }));
  const kitchen = t.mock.method(email, 'sendKitchenOrderAlert', async () => true);
  const receipt = t.mock.method(email, 'sendCustomerOrderReceipt', async () => true);
  const lookup = t.mock.method(User, 'findById', () => ({ lean: async () => null }));
  const notify = action => execute({ action, event: 'payment.captured' }, Date.now());
  assert.equal(await notify('receipt'), 'review');
  assert.equal(await notify('ticket'), 'done');
  lookup.mock.mockImplementation(() => { throw new Error('private-marker'); });
  await assert.rejects(notify('receipt'));
  assert.equal(await notify('ticket'), 'done');
  lookup.mock.mockImplementation(() => ({ lean: async () => ({
    email: 'buyer@example.test,other@example.test',
  }) }));
  assert.equal(await notify('receipt'), 'review');
  assert.equal(await notify('ticket'), 'done');
  assert.equal(kitchen.mock.callCount(), 3);
  assert.equal(receipt.mock.callCount(), 0);
});

test('an owner-assisted receipt goes to the stored buyer even if the kitchen send fails', async t => {
  t.mock.method(Order, 'findById', () => ({ lean: async () => order }));
  const buyer = 'buyer@example.test';
  const lookup = t.mock.method(User, 'findById', () => ({ lean: async () => ({ email: buyer }) }));
  const receipt = t.mock.method(email, 'sendCustomerOrderReceipt', async () => true);
  t.mock.method(email, 'sendKitchenOrderAlert', async () => { throw new Error('private-marker'); });
  await assert.rejects(execute({ action: 'ticket' }, Date.now()));
  assert.equal(lookup.mock.callCount(), 0);
  assert.equal(await execute({ action: 'receipt', event: 'payment.captured' }, Date.now()), 'done');
  assert.equal(lookup.mock.calls[0].arguments[0], order.customer);
  assert.equal(receipt.mock.callCount(), 1);
  assert.deepEqual(receipt.mock.calls[0].arguments, [buyer, order]);
});

test('owner notices escape catalog data, omit private order notes and use the kitchen mailbox', async t => {
  process.env.EMAIL_USER = 'sender@example.test';
  process.env.EMAIL_PASS = 'fixture';
  process.env.KITCHEN_NOTIFICATION_EMAIL = 'owner@example.test';
  const sendMail = t.mock.fn(async () => ({ messageId: 'fixture' }));
  t.mock.method(require('nodemailer'), 'createTransport', () => ({ sendMail }));
  delete require.cache[require.resolve('../services/emailService')];
  const { sendOwnerNotice } = require('../services/emailService');
  const details = { ...order, _id: '0123456789abcdef01234567',
    customizations: { dietaryNote: 'private-marker' },
    fulfillment: { timeSlot: 'morning_10_13', deliveryDate: '2099-06-15' } };
  for (const action of ['stock', 'review', 'reminder']) {
    assert.equal(await sendOwnerNotice(details, action, ['Choco <mini> & cake']), true);
  }
  for (const { arguments: [msg] } of sendMail.mock.calls) {
    assert.equal(msg.to, 'owner@example.test');
    assert.match(msg.html, /Choco &lt;mini&gt; &amp; cake/);
    assert.doesNotMatch(msg.html, /private-marker/);
  }
});
