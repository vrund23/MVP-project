'use strict';

const User = require('../models/User');
const { validEmail } = require('../validation');
const logger = require('../logger');
const { requestLogFields } = require('../middleware/requestContext');
const email = require('./emailService');

// Start each task independently, only after its order write has succeeded.
// Keep a failed recipient lookup or provider call out of the HTTP response.
function defer(task) {
  setImmediate(async () => {
    try {
      await task();
    } catch {
      logger.error('Order notification failed', requestLogFields());
    }
  });
}

function sendToBuyer(recipient, order, send) {
  if (!validEmail(recipient)) {
    logger.error('Customer email unavailable', requestLogFields());
    return;
  }
  return send(recipient, order);
}

exports.dispatchOrderConfirmationAlerts = (customerEmail, order) => {
  defer(() => email.sendKitchenOrderAlert(order));
  defer(async () => {
    // Owner-assisted payments do not carry the buyer's address.
    const recipient = validEmail(customerEmail)
      ? customerEmail
      : (await User.findById(order.customer).select('email'))?.email;
    return sendToBuyer(recipient, order, email.sendCustomerOrderReceipt);
  });
};

exports.dispatchStatusUpdate = (customerEmail, order) => {
  defer(() => sendToBuyer(customerEmail, order, email.sendStatusUpdateEmail));
};

exports.dispatchCancellation = (customerEmail, order) => {
  defer(() => sendToBuyer(customerEmail, order, email.sendCancellationEmail));
};
