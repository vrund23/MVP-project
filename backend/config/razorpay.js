const Razorpay = require('razorpay');

const { RAZORPAY_KEY_ID: key_id, RAZORPAY_KEY_SECRET: key_secret } = process.env;
// Missing gateway configuration must leave COD available.
const client = key_id?.trim() && key_secret?.trim() ? new Razorpay({ key_id, key_secret }) : null;

// This SDK version does not forward a top-level timeout to its Axios client.
// Bound the actual gateway request without racing or replaying order creation.
if (client) client.api.rq.defaults.timeout = 15_000;

module.exports = client;
