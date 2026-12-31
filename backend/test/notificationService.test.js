'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: nextTurn } = require('node:timers/promises');
const User = require('../models/User');
const email = require('../services/emailService');
const notifications = require('../services/notificationService');

test('a missing or unavailable buyer does not suppress the kitchen ticket', async t => {
  const order = { customer: '0123456789abcdef01234567' };
  const kitchen = t.mock.method(email, 'sendKitchenOrderAlert', async () => {});
  const receipt = t.mock.method(email, 'sendCustomerOrderReceipt', async () => {});
  const log = t.mock.method(console, 'error', () => {});
  const lookup = t.mock.method(User, 'findById', () => ({
    select: async () => null,
  }));
  notifications.dispatchOrderConfirmationAlerts(null, order);
  await nextTurn();
  assert.equal(kitchen.mock.callCount(), 1);
  lookup.mock.mockImplementation(() => { throw new Error('private-marker'); });
  notifications.dispatchOrderConfirmationAlerts(null, order);
  await nextTurn();
  lookup.mock.mockImplementation(() => ({ select: async () => ({
    email: 'buyer@example.test,other@example.test',
  }) }));
  notifications.dispatchOrderConfirmationAlerts(order.customer, order);
  await nextTurn();
  assert.equal(kitchen.mock.callCount(), 3);
  assert.equal(receipt.mock.callCount(), 0);
  assert.equal(log.mock.callCount(), 3);
  assert.doesNotMatch(JSON.stringify(log.mock.calls.map(call => call.arguments)), /private-marker/);
});

test('an owner-assisted receipt goes to the stored buyer even if the kitchen send fails', async t => {
  const order = { customer: '0123456789abcdef01234567' };
  const log = t.mock.method(console, 'error', () => {});
  const buyer = 'buyer@example.test';
  const lookup = t.mock.method(User, 'findById', () => ({ select: async () => ({ email: buyer }) }));
  const receipt = t.mock.method(email, 'sendCustomerOrderReceipt', async () => {});
  t.mock.method(email, 'sendKitchenOrderAlert', async () => { throw new Error('private-marker'); });
  notifications.dispatchOrderConfirmationAlerts(null, order);
  assert.equal(lookup.mock.callCount(), 0);
  await nextTurn();
  assert.equal(lookup.mock.calls[0].arguments[0], order.customer);
  assert.equal(receipt.mock.callCount(), 1);
  assert.deepEqual(receipt.mock.calls[0].arguments, [buyer, order]);
  assert.equal(log.mock.callCount(), 1);
  assert.doesNotMatch(JSON.stringify(log.mock.calls[0].arguments), /private-marker/);
});
