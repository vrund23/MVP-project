const Razorpay = require('razorpay');

const credentials = require('./environment').razorpayConfig();
// Missing gateway configuration must leave COD available.
const client = credentials ? new Razorpay(credentials) : null;

// This SDK version does not forward a top-level timeout to its Axios client.
// Bound the actual gateway request without racing or replaying order creation.
if (client) {
  client.api.rq.defaults.timeout = 15_000;
  // The SDK keeps only response.status and response.data.error. Preserve the
  // retry hint there without retaining the raw provider body or credentials.
  client.api.rq.interceptors.response.use(undefined, failure => {
    const { status, headers } = failure.response || {};
    throw { response: { status, data: { error: { retryAfter: headers?.['retry-after'] } } } };
  });
}

module.exports = client;
