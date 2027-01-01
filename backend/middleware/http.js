'use strict';

const express = require('express');
const mongoose = require('mongoose');
const ServiceError = require('../services/ServiceError');
const { unsafeKey, readJson, isObject } = require('../serialization');

function fail(res, status, message) {
  return res.status(status).json({ success: false, message });
}

// Express 5 returns a fresh query object from a getter. Read without mutating it.
// All supported filters are flat and single-valued. Repeated names parse as arrays.
function validateQuery(req, res, next) {
  for (const [key, value] of Object.entries(req.query)) {
    if (!key || unsafeKey(key) || /[\[\]\x00-\x1f]/.test(key) || typeof value !== 'string') {
      return fail(res, 400, 'Use a single value for each query field and plain field names.');
    }
  }
  next();
}

const parseJson = express.json({
  limit: '10kb',
  reviver: readJson,
  verify(_req, _res, buffer) {
    // Express otherwise treats an empty decompressed or chunked body as {}.
    if (!buffer.length) throw Object.assign(new Error('Empty JSON body'), { type: 'entity.empty' });
  },
});

function requireObject(req, res, next) {
  if (req.method === 'PATCH') res.set('Accept-Patch', 'application/json');
  const isJson = req.is('application/json');
  if (isJson === null || req.get('Content-Length') === '0') {
    return fail(res, 400, 'A JSON request body is required.');
  }
  if (!isJson) {
    return fail(res, 415, 'Content-Type must be application/json.');
  }
  if (!isObject(req.body)) {
    return fail(res, 400, 'The request body must be a JSON object.');
  }
  next();
}

// Express flattens the pair at the existing requireJson position on each route.
const requireJson = [parseJson, requireObject];

// Fall through here after real handlers. Share one method list between
// discovery, browser preflight, and 405 responses (GET also serves HEAD).
function methodNotAllowed(...methods) {
  if (methods.includes('GET')) methods.push('HEAD');
  const allow = [...methods, 'OPTIONS'].join(', ');
  return (req, res) => {
    res.set('Allow', allow);
    if (methods.includes('PATCH')) res.set('Accept-Patch', 'application/json');
    if (req.method === 'OPTIONS') {
      if (req.get('Origin')) res.set('Access-Control-Allow-Methods', allow);
      return res.status(204).end();
    }
    return fail(res, 405, 'Method not allowed for this endpoint.');
  };
}

function notFound(req, res) {
  // Classify misses without recording user-controlled paths or query strings.
  if (/^\/api(?:\/|$)/i.test(req.path)) res.locals.failureCode = 'UNKNOWN_API_ROUTE';
  else if (req.path === '/favicon.ico') res.locals.failureCode = 'MISSING_FAVICON';
  else res.locals.failureCode = 'UNKNOWN_WEB_ROUTE';
  return fail(res, 404, 'Endpoint not found.');
}

function databaseUnavailable(err) {
  const driver = mongoose.mongo;
  return err instanceof mongoose.Error.MongooseServerSelectionError ||
    err instanceof driver.MongoServerSelectionError ||
    err instanceof driver.MongoNetworkError ||
    err instanceof driver.MongoOperationTimeoutError ||
    err instanceof driver.MongoNotConnectedError ||
    err instanceof driver.MongoTopologyClosedError ||
    err.name === 'MongoWaitQueueTimeoutError' ||
    (err instanceof driver.MongoError &&
      (err.hasErrorLabel('UnknownTransactionCommitResult') || err.hasErrorLabel('TransientTransactionError')));
}

// Express 5 forwards rejected async handlers here. Never return raw exceptions.
function handleError(err, req, res, next) {
  // Express's final handler would log the raw exception. A partial response
  // cannot be repaired. Close it and let requestContext log the interruption.
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) return res.destroy();
  res.set('Cache-Control', 'no-store');
  // Serialization can fail after a handler sets success-only navigation headers.
  res.removeHeader('Location');
  res.removeHeader('Link');
  // Catalog serialization can fail after stripping per-request response headers.
  if (req.context) res.set('X-Request-ID', req.context.requestId);

  if (err instanceof ServiceError) {
    if (Number.isFinite(err.retryMs) && err.retryMs > 0) {
      res.set('Retry-After', String(Math.ceil(err.retryMs / 1000)));
    }
    if (err.status === 502) res.locals.failureCode = 'UPSTREAM_FAILURE';
    if (err.status === 503) res.locals.failureCode = 'SERVICE_UNAVAILABLE';
    return fail(res, err.status, err.message);
  }
  if (err.code === 'ORIGIN_DENIED') {
    res.locals.failureCode = 'ORIGIN_DENIED';
    return fail(res, 403, 'Origin not allowed.');
  }
  if (err.type === 'entity.too.large') {
    return fail(res, 413, 'Request exceeds the 10 KiB JSON limit.');
  }
  if (err.type === 'encoding.unsupported' || err.type === 'charset.unsupported') {
    return fail(res, 415, 'Unsupported request encoding.');
  }
  if (err.type === 'entity.empty') {
    return fail(res, 400, 'A JSON request body is required.');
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

  const status = databaseUnavailable(err) ? 503 : 500;
  res.locals.failureCode = status === 503 ? 'DATABASE_UNAVAILABLE' : 'INTERNAL_ERROR';
  // A write can have committed even if the response or transaction acknowledgement failed.
  if (req.method === 'POST' && req.context?.basePath === '/api/orders') {
    return fail(res, status, 'Unable to confirm checkout. Check your orders before resubmitting.');
  }
  return fail(res, status, status === 503
    ? 'Service temporarily unavailable.'
    : 'Unable to complete your request.');
}

module.exports = { validateQuery, requireJson, methodNotAllowed, notFound, handleError };
