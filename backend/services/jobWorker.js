'use strict';

const { randomUUID } = require('node:crypto');
const Job = require('../models/Job');
const logger = require('../logger');
const { requestLogFields, runJobContext } = require('../middleware/requestContext');
const { mailConfig, webhookSecret, razorpayConfig } = require('../config/environment');
const { financial } = require('./notificationService');
const { execute } = require('./jobHandlers');

const minute = 60000;
const delays = [1, 5, 15, 60];

async function recover(now) {
  const expired = { state: 'running', dueAt: { $lte: new Date(now) } };
  // A crashed sender may have handed the message to the provider. A human
  // must check its delivery history before replay. Gateway reads are safe.
  const held = await Job.updateMany({ ...expired, $or: [
    { action: { $nin: financial } }, { attempts: { $gt: delays.length } },
  ] }, { $set: { state: 'failed', reason: 'LEASE_EXPIRED' }, $unset: { lease: 1 } });
  if (held.modifiedCount) logger.error('Expired jobs need review', { count: held.modifiedCount });
  await Job.updateMany({ ...expired, action: { $in: financial }, attempts: { $lte: delays.length } },
    { $set: { state: 'queued' }, $unset: { lease: 1 } });
}

async function processJob(job, clock) {
  let outcome;
  try {
    outcome = await execute(job, clock());
  } catch (error) {
    outcome = error?.uncertain ? 'uncertain' : 'retry';
  }
  const now = clock();
  const set = {};
  if (outcome instanceof Date) {
    Object.assign(set, { state: 'queued', dueAt: outcome, attempts: 0 });
  } else if (outcome === 'skipped' || outcome === 'done') {
    Object.assign(set, { state: outcome, finishedAt: new Date(now) });
  } else if (outcome === 'retry' && job.attempts <= delays.length) {
    Object.assign(set, { state: 'queued', dueAt: new Date(now + delays[job.attempts - 1] * minute) });
    logger.warn('Background job retry scheduled', { ...requestLogFields(), count: job.attempts });
  } else {
    set.state = 'failed';
    set.reason = outcome === 'uncertain' ? 'DELIVERY_UNKNOWN' :
      outcome === 'retry' ? 'RETRIES_EXHAUSTED' : 'REVIEW_REQUIRED';
    logger.error('Background job needs review', { ...requestLogFields(), code: set.reason });
  }

  // Never let an expired worker acknowledge a later attempt. A failed DB ack
  // is intentionally outside the catch above, not treated as a provider failure.
  const result = await Job.updateOne({ _id: job._id, state: 'running', lease: job.lease },
    { $set: set, $unset: { lease: 1 } });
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
      { $set: { state: 'running', dueAt: new Date(now + 3 * minute), lease: randomUUID() },
        $inc: { attempts: 1 } },
      { sort: { dueAt: 1, _id: 1 }, returnDocument: 'after' },
    ).lean();
    if (!job) break;
    await runJobContext(job, () => processJob(job, clock));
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

async function retry(id) {
  if (!/^[a-f0-9]{24}$/.test(id)) throw new Error('Invalid job ID');
  const result = await Job.updateOne({ _id: id, state: 'failed' },
    { $set: { state: 'queued', dueAt: new Date(), attempts: 0 }, $unset: { reason: 1 } });
  if (!result.modifiedCount) throw new Error('No failed job matched');
}

module.exports = { startWorker, runBatch, retry };
