'use strict';

const Job = require('../models/Job');
const { mailConfig } = require('../config/environment');
const { HOUR, bakeryMidnight, slotHours } = require('../validation');
const { requestLogFields } = require('../middleware/requestContext');

const minute = 60000;
const financial = Object.freeze(['capture', 'refund']);
const slotStart = order => bakeryMidnight(new Date(order.fulfillment.deliveryDate)) +
  slotHours[order.fulfillment.timeSlot] * HOUR;

// The jobs are the outbox. All subscribers are persisted with the winning
// business write, never from an HTTP callback after commit.
async function publish(session, order, event, actions) {
  if (!session) throw new Error('Publishing requires an order transaction');
  const { requestId, method, role } = requestLogFields();
  const enabled = mailConfig();
  const jobs = actions.filter(({ action }) => enabled || financial.includes(action))
    .map(job => ({
      order: order._id, event, requestId, method, role, dueAt: new Date(Date.now()), ...job,
    }));
  if (jobs.length) await Job.insertMany(jobs, { session, ordered: true });
}

exports.dispatchPendingPayment = (session, order) => publish(session, order, 'checkout.pending', [
  { action: 'capture', dueAt: new Date(Date.now() + 10 * minute) },
  { action: 'review', dueAt: new Date(Date.now() + 15 * minute) },
]);

exports.dispatchOrderConfirmationAlerts = (session, order) => {
  const cod = order.payment.method === 'cod';
  const actions = [{ action: 'ticket' }, { action: 'receipt' }, { action: 'stock' }];
  if (!cod) actions.push({ action: 'refund', dueAt: new Date(Date.now() + 15 * minute) });
  // Skip the extra email for orders already inside the reminder window.
  const reminder = order.fulfillment && slotStart(order) - 24 * HOUR;
  if (reminder > Date.now()) actions.push({ action: 'reminder', dueAt: new Date(reminder) });
  return publish(session, order, cod ? 'order.placed' : 'payment.captured', actions);
};

exports.dispatchStatusUpdate = (session, order) => publish(session, order,
  'order.' + order.orderStatus, [{ action: 'status', status: order.orderStatus }]);

exports.dispatchCancellation = (session, order) => {
  const actions = [{ action: 'cancellation' }];
  if (order.payment?.razorpayOrderId && order.payment.method !== 'cod') {
    actions.push({ action: 'refund', dueAt: new Date(Date.now() + 15 * minute) });
  }
  return publish(session, order, 'order.cancelled', actions);
};

exports.slotStart = slotStart;
exports.financial = financial;
