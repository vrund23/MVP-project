const payments = require('../services/paymentService');

exports.createRazorpayOrder = async (req, res) => {
  const data = await payments.createRazorpayOrder(req.user, req.body.orderId);
  res.json({ success: true, data });
};

exports.verifyPayment = async (req, res) => {
  const { order, alreadyVerified } = await payments.verifyPayment(req.user, req.body);
  res.json({
    success: true,
    message: alreadyVerified ? 'Payment already verified.' : 'Payment verified successfully. Order confirmed.',
    data: order,
  });
};
