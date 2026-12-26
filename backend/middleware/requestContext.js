'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');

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
    role: context.actor?.role ?? 'anonymous',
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
    if (res.writableFinished && res.statusCode < 500) return;
    const template = req.route?.path;
    console.error(res.writableFinished ? 'API request failed' : 'API request interrupted', {
      ...requestLogFields(context),
      route: typeof template === 'string' ? context.basePath + template : context.basePath || null,
      status: res.headersSent ? res.statusCode : null,
    });
  });

  // Store only small metadata. In particular, deferred work must not retain
  // the request, response, raw body, or credentials through this store.
  storage.run(context, next);
}

module.exports = { requestContext, getRequestContext, requestLogFields };
