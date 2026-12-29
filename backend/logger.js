'use strict';

const { ConfigurationError } = require('./config/environment');

let minimum = 'info';

function setLevel(level) {
  minimum = level;
}

// Only fixed diagnostics may cross from drivers and libraries into the logs.
// In particular, a provider can put private values in both error.name and error.code.
const knownCodes = new Set([
  'EACCES', 'EADDRINUSE', 'EADDRNOTAVAIL', 'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT',
  'WRITABLE_REPLICA_SET_OR_MONGOS_REQUIRED',
  'ERR_ERL_PERMISSIVE_TRUST_PROXY', 'ERR_ERL_UNEXPECTED_X_FORWARDED_FOR',
  'ERR_ERL_FORWARDED_HEADER', 'ERR_ERL_INVALID_IP_ADDRESS', 'ERR_ERL_DOUBLE_COUNT',
]);

function diagnosticCode(error) {
  if (error instanceof ConfigurationError || knownCodes.has(error?.code)) return error.code;
  if (error?.code === 11000) return 'DUPLICATE_KEY';
  if (error?.code === 85 || error?.code === 86) return 'INDEX_CONFLICT';
  if (error?.code === 18) return 'DATABASE_AUTH_FAILED';
  if (error?.name === 'MongooseServerSelectionError') return 'DATABASE_UNAVAILABLE';
  return 'UNEXPECTED_ERROR';
}

// Events are application literals. Select fields instead of serializing an arbitrary
// object, Express request, provider response or Error. One JSON line per event.
function write(level, event, fields = {}) {
  if (level === 'info' && minimum !== 'info') return;
  if (level === 'warn' && minimum === 'error') return;
  try {
    const { requestId, method, route, status, role, durationMs, code, port, count, disabled } = fields;
    const line = JSON.stringify({
      timestamp: new Date().toISOString(), level, event,
      requestId, method, route, status, role, durationMs, code, port, count, disabled,
    });
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
  } catch {
    // A failed log sink must not fail a checkout or trigger a second email.
  }
}

module.exports = {
  setLevel, diagnosticCode,
  info: (event, fields) => write('info', event, fields),
  warn: (event, fields) => write('warn', event, fields),
  error: (event, fields) => write('error', event, fields),
};
