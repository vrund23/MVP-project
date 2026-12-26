// services/notificationService.js
const User = require('../models/User');
const { requestLogFields } = require('../middleware/requestContext');
const { sendCustomerOrderReceipt, sendKitchenOrderAlert } = require('./emailService');

exports.dispatchOrderConfirmationAlerts = (customerEmailOrId, order) => {
  setImmediate(async () => {
    try {
      let recipientEmail = customerEmailOrId;

      // If email was not passed or is an ObjectId, fetch the real email from DB
      if (!recipientEmail || recipientEmail.includes('@') === false) {
        const customer = await User.findById(order.customer).select('email');
        recipientEmail = customer?.email;
      }

      if (!recipientEmail) {
        console.error('Customer email unavailable', requestLogFields());
        return;
      }

      await Promise.allSettled([
        sendCustomerOrderReceipt(recipientEmail, order),
        sendKitchenOrderAlert(order)
      ]);
    } catch {
      console.error('Order notification failed', requestLogFields());
    }
  });
};