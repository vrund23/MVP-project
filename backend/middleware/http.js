'use strict';

const mongoose = require('mongoose');

function fail(res, status, message) {
  return res.status(status).json({ success: false, message });
}

// Run on JSON endpoints after access checks. Keep multipart uploads separate.
function requireJson(req, res, next) {
  const isJson = req.is('application/json');
  if (isJson === null || req.get('Content-Length') === '0') {
    return fail(res, 400, 'A JSON request body is required.');
  }
  if (!isJson) {
    return fail(res, 415, 'Content-Type must be application/json.');
  }
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return fail(res, 400, 'The request body must be a JSON object.');
  }
  next();
}

// Register after the real handlers so Express can handle HEAD through GET.
function methodNotAllowed(...methods) {
  if (methods.includes('GET')) methods.push('HEAD');
  const allow = [...methods, 'OPTIONS'].join(', ');
  return (req, res) => {
    res.set('Allow', allow);
    return fail(res, 405, 'Method not allowed for this endpoint.');
  };
}

function notFound(req, res) {
  return fail(res, 404, 'Endpoint not found.');
}

// Express 5 forwards rejected async handlers here. Never return raw exceptions.
function handleError(err, req, res, next) {
  if (res.headersSent) return next(err);
  res.set('Cache-Control', 'no-store');

  if (err.code === 'ORIGIN_DENIED') {
    return fail(res, 403, 'Origin not allowed.');
  }
  if (err.type === 'entity.too.large') {
    return fail(res, 413, 'Request exceeds the 10 KiB JSON limit.');
  }
  if (err.type === 'encoding.unsupported' || err.type === 'charset.unsupported') {
    return fail(res, 415, 'Unsupported request encoding.');
  }
  if (err.type === 'entity.parse.failed') {
    return fail(res, 400, 'Invalid JSON request body.');
  }
  if (err.status === 400 || err instanceof mongoose.Error.CastError ||
      err instanceof mongoose.Error.ValidationError) {
    return fail(res, 400, 'Invalid request data.');
  }
  if (err.code === 11000) {
    return fail(res, 409, 'A record with these details already exists.');
  }

  console.error('API request failed', { method: req.method, route: req.route?.path, name: err.name });
  return fail(res, 500, 'Unable to complete your request. Please try again later.');
}

module.exports = { requireJson, methodNotAllowed, notFound, handleError };
