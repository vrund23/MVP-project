'use strict';

const mongoose = require('mongoose');
const { checkEnvironment } = require('../config/environment');
const { connectDatabase } = require('../config/database');
const logger = require('../logger');

async function main([command, id, flag, extra]) {
  if (!['once', 'status', 'retry', 'resolve'].includes(command) || extra !== undefined ||
      (flag !== undefined && !(command === 'retry' && flag === '--confirmed-unsent')) ||
      (['retry', 'resolve'].includes(command) ? !/^[a-f0-9]{24}$/.test(id) : id !== undefined)) {
    throw new Error('Invalid job arguments');
  }
  const { uri, logLevel, disabled } = checkEnvironment();
  logger.setLevel(logLevel);
  if (disabled.length) logger.warn('Services disabled due to missing or invalid credentials', { disabled });
  await connectDatabase(uri);
  const Job = require('../models/Job');
  const { runBatch, retry, resolve } = require('../services/jobWorker');
  await Job.init();
  if (command === 'status') {
    const counts = await Job.aggregate([{ $group: { _id: '$state', count: { $sum: 1 } } }]);
    const due = await Job.countDocuments({ state: 'queued', dueAt: { $lte: new Date() } });
    const failures = await Job.find({ state: 'failed' }, 'order action reason attempts requestId history')
      .sort({ dueAt: 1 }).limit(50).lean();
    console.log(JSON.stringify({ counts, due, failures }));
  } else if (command === 'retry') {
    await retry(id, flag === '--confirmed-unsent');
    logger.info('Failed job requeued');
  } else if (command === 'resolve') {
    await resolve(id);
    logger.info('Failed job resolved without replay');
  } else {
    logger.info('Background batch complete', { count: await runBatch() });
  }
}

main(process.argv.slice(2)).finally(() => mongoose.disconnect()).catch(error => {
  logger.error('Job command failed', { code: logger.diagnosticCode(error) });
  process.exitCode = 1;
});
