'use strict';

const { randomUUID } = require('node:crypto');
const Job = require('../models/Job');
const logger = require('../logger');
const { requestLogFields, runJobContext } = require('../middleware/requestContext');
const { mailConfig, webhookSecret, razorpayConfig } = require('../config/environment');
const { financial } = require('./notificationService');
const { execute } = require('./jobHandlers');

const minute = 60000;
const { retryDelay } = require('./reliability');
const maxAttempts = 5;
const leaseMs = 3 * minute;

// Only fixed internal codes, no raw errors or provider data.
function history(code, at, attempt) {
  return { history: { $each: [{ code, at: new Date(at), attempt }], $slice: -20 } };
}

function owns(job, now) {
  return { _id: job._id, state: 'running', lease: job.lease, dueAt: { $gt: new Date(now) } };
}

async function renew(job, now) {
  const result = await Job.updateOne(owns(job, now), { $set: { dueAt: new Date(now + leaseMs) } });
  if (!result.matchedCount) throw new Error('Expired claim');
}

async function recover(now) {
  const expired = { state: 'running', dueAt: { $lte: new Date(now) } };
  // A crashed sender may have handed the message to the provider. A human
  // must check its delivery history before replay. Gateway reads are safe.
  const held = await Job.updateMany({ ...expired, $or: [
    { action: { $nin: financial } }, { attempts: { $gte: maxAttempts } },
  ] }, { $set: { state: 'failed', reason: 'LEASE_EXPIRED' }, $push: history('LEASE_EXPIRED', now), $unset: { lease: 1 } });
  if (held.modifiedCount) logger.error('Expired jobs need review', { count: held.modifiedCount });
  await Job.updateMany({ ...expired, action: { $in: financial }, attempts: { $lt: maxAttempts } },
    { $set: { state: 'queued' }, $push: history('LEASE_RECOVERED', now), $unset: { lease: 1 } });
}

async function processJob(job, clock) {
  let outcome, wait = 0;
  try {
    outcome = await execute(job, clock());
  } catch (error) {
    wait = error?.retryMs || 0;
    outcome = error?.uncertain ? 'uncertain' : error?.deferred ? 'deferred' :
      error?.permanent ? 'permanent' : 'retry';
  }
  const now = clock();
  const set = {};
  if (outcome instanceof Date) {
    Object.assign(set, { state: 'queued', dueAt: outcome, attempts: 0 });
  } else if (outcome === 'skipped' || outcome === 'done') {
    Object.assign(set, { state: outcome, finishedAt: new Date(now) });
  } else if (outcome === 'deferred') {
    // No provider attempt was made. Do not drain the retry budget during an outage.
    Object.assign(set, { state: 'queued', attempts: job.attempts - 1,
      dueAt: new Date(now + Math.max(wait, 5000) + Math.floor(Math.random() * 5000)) });
  } else if (outcome === 'retry' && job.attempts < maxAttempts) {
    Object.assign(set, { state: 'queued', dueAt: new Date(now + retryDelay(job.attempts, wait)) });
    logger.warn('Background job retry scheduled', { ...requestLogFields(), count: job.attempts });
  } else {
    set.state = 'failed';
    set.reason = outcome === 'uncertain' ? 'DELIVERY_UNKNOWN' :
      outcome === 'permanent' ? 'PROVIDER_REJECTED' : outcome === 'retry' ? 'RETRIES_EXHAUSTED' : 'REVIEW_REQUIRED';
    logger.error('Background job needs review', { ...requestLogFields(), code: set.reason });
  }

  // Never let an expired worker acknowledge a later attempt. A failed DB ack
  // is intentionally outside the catch above, not treated as a provider failure.
  const update = { $set: set, $unset: { lease: 1 } };
  if (set.reason || outcome === 'retry') {
    update.$push = history(set.reason || 'RETRY_SCHEDULED', now, job.attempts);
  }
  const result = await Job.updateOne(owns(job, now), update);
  if (!result.matchedCount) logger.warn('Background job lost its lease', requestLogFields());
}

async function runBatch({ clock = Date.now, stopped = () => false, limit = 25, checkExpired = true } = {}) {
  const mail = Boolean(mailConfig());
  const gateway = Boolean(razorpayConfig() && webhookSecret());
  if (!mail && !gateway) return 0;
  if (checkExpired) await recover(clock());
  const enabled = !mail ? { action: { $in: financial } } :
    !gateway ? { action: { $nin: financial } } : {};
  let count = 0;
  while (!stopped() && count < limit) {
    const now = clock();
    const job = await Job.findOneAndUpdate(
      { ...enabled, state: 'queued', dueAt: { $lte: new Date(now) } },
      { $set: { state: 'running', dueAt: new Date(now + leaseMs), lease: randomUUID() },
        $inc: { attempts: 1 } },
      { sort: { dueAt: 1, _id: 1 }, returnDocument: 'after' },
    ).lean();
    if (!job) break;
    await runJobContext(job, () => processJob(job, clock), () => renew(job, clock()));
    count++;
  }
  return count;
}

function startWorker() {
  let stopped = false;
  let timer;
  let current;
  let nextRecovery = 0;
  function tick() {
    const checkExpired = Date.now() >= nextRecovery;
    if (checkExpired) nextRecovery = Date.now() + minute;
    current = runBatch({ stopped: () => stopped, checkExpired }).catch(error => {
      logger.error('Background worker failed', { code: logger.diagnosticCode(error) });
    }).then(count => {
      if (!stopped) timer = setTimeout(tick, count === 25 ? 100 : 5000);
    });
  }
  tick();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await current;
  };
}

async function review(id, resolve, confirmedUnsent) {
  if (!/^[a-f0-9]{24}$/.test(id)) throw new Error('Invalid job ID');
  const filter = { _id: id, state: 'failed' };
  if (!resolve && !confirmedUnsent) {
    filter.$or = [{ action: { $in: financial } },
      { reason: { $nin: ['DELIVERY_UNKNOWN', 'LEASE_EXPIRED'] } }];
  }
  const now = new Date();
  const update = resolve
    ? { $set: { state: 'resolved', finishedAt: now } }
    : { $set: { state: 'queued', dueAt: now, attempts: 0 }, $unset: { reason: 1 } };
  update.$push = history(resolve ? 'RESOLVED' : confirmedUnsent ? 'CONFIRMED_UNSENT' : 'MANUAL_RETRY', now);
  const result = await Job.updateOne(filter, update);
  if (!result.modifiedCount) throw new Error('No eligible failed job matched');
}

const retry = (id, confirmedUnsent = false) => review(id, false, confirmedUnsent);
const resolve = id => review(id, true, false);

module.exports = { startWorker, runBatch, retry, resolve };
