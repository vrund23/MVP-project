// middleware/rateLimiter.js
const rateLimit = require('express-rate-limit');
const logger = require('../logger');
const { requestLogFields } = require('./requestContext');

// The library's default logger prints raw errors, including stack traces.
function diagnostic(error) {
  return { ...requestLogFields(), code: logger.diagnosticCode(error) };
}
const limiterLogger = {
  error: error => logger.error('Rate limiter error', diagnostic(error)),
  warn: error => logger.warn('Rate limiter warning', diagnostic(error)),
};

// 1. General API Limiter (Public browsing & catalog queries)
exports.apiLimiter = rateLimit({
  logger: limiterLogger,
  skip: req => req.method === 'OPTIONS',
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // Limit each IP to 100 requests per 15 minutes
  standardHeaders: true, // Return standard RateLimit-* headers
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many requests from this IP, please try again after 15 minutes.'
  }
});

// 2. Strict Auth Limiter (Prevents login/registration brute-force)
exports.authLimiter = rateLimit({
  logger: limiterLogger,
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 50, // Max 50 attempts per 15 minutes
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many authentication attempts. Account temporarily throttled for 15 minutes.'
  }
});

// 3. Checkout & Payment Limiter (Prevents checkout bot spam & gateway abuse)
exports.checkoutLimiter = rateLimit({
  logger: limiterLogger,
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 15, // Max 15 checkout/payment attempts per 10 minutes
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many order requests initiated. Please wait 10 minutes before retrying.'
  }
});