const Razorpay = require('razorpay');

const { RAZORPAY_KEY_ID: key_id, RAZORPAY_KEY_SECRET: key_secret } = process.env;
// Missing gateway configuration must leave COD available.
module.exports = key_id?.trim() && key_secret?.trim() ? new Razorpay({ key_id, key_secret }) : null;
