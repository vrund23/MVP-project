'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');

const { record } = require('../services/performance');
const logger = require('../logger');

const storage = new AsyncLocalStorage();

function getRequestContext() {
  return storage.getStore();
}

// Allowlist fields for logs. The authenticated ID is available to services but
// must never be copied to logs alongside email addresses, headers or payloads.
function requestLogFields(context = getRequestContext()) {
  if (!context) return {};
  return {
    requestId: context.requestId,
    method: context.method,
    role: ['owner', 'customer'].includes(context.actor?.role) ? context.actor.role : 'anonymous',
    durationMs: Math.round(performance.now() - context.startedAt),
  };
}

function requestContext(req, res, next) {
  // Generate our own reference even if an untrusted client supplies the header.
  const context = {
    requestId: randomUUID(),
    method: req.method,
    startedAt: performance.now(),
    basePath: '',
    actor: null,
  };
  req.context = context;
  res.set('X-Request-ID', context.requestId);

  // A response closes once, either after finishing or on disconnect. Socket
  // callbacks can run outside the original async scope, so use this request's context.
  res.once('close', () => {
    const template = req.route?.path;
    const fields = {
      ...requestLogFields(context),
      // Unmatched URLs and path parameters can contain private data.
      route: typeof template === 'string' ? context.basePath + template : context.basePath || null,
      status: res.headersSent ? res.statusCode : null,
      code: res.locals.failureCode,
    };
    const failed = !res.writableFinished || res.statusCode >= 500;
    record('http', fields.durationMs, failed);
    if (req.method === 'POST' && fields.route === '/api/orders/') record('checkout', fields.durationMs, failed);
    if (res.statusCode === 304) record('revalidated', fields.durationMs);
    if (!res.writableFinished) logger.error('API request interrupted', fields);
    else if (res.statusCode >= 500) logger.error('API request failed', fields);
    else if (res.statusCode >= 400) logger.warn('API request rejected', fields);
    else logger.info('API request completed', fields);
  });

  // Store only small metadata. In particular, deferred work must not retain
  // the request, response, raw body, or credentials through this store.
  storage.run(context, next);
}

// Restore only the server-generated correlation fields, never actor credentials.
function runJobContext({ _id, requestId, method, role }, task, renewLease) {
  return storage.run({ jobId: String(_id), renewLease, requestId, method, actor: { role }, startedAt: performance.now() }, task);
}

module.exports = { requestContext, getRequestContext, requestLogFields, runJobContext };
