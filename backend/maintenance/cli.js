'use strict';

const fs = require('node:fs/promises');
const { parse } = require('dotenv');
const mongoose = require('mongoose');
const { checkAtlasTarget } = require('../config/environment');
const { connectDatabase, databaseStatus } = require('../config/database');
const { diagnosticCode } = require('../logger');
const { backupKey, backup, readBackup, restore, summary } = require('./backup');
const { migrate } = require('./migrations');

function local(options) {
  if (!options.directConnection || options.hosts.length !== 1 ||
      !['127.0.0.1', '::1'].includes(options.hosts[0].host) || options.proxyHost) {
    throw new Error('DIRECT_LOOPBACK_REQUIRED');
  }
}

function target(env) {
  const { EXPECTED_DB_NAME: name, STORE_ENV: environment, MONGODB_URI: uri } = env;
  const options = new mongoose.mongo.MongoClient(uri).options;
  if (!name || name !== options.dbName) throw new Error('DATABASE_TARGET_MISMATCH');
  if (environment === 'local') {
    local(options);
    if (env.RENDER === 'true' || env.NODE_ENV === 'production' ||
        !/^(store_test_[\w-]+|[\w-]+_local)$/.test(name)) throw new Error('INVALID_LOCAL_TARGET');
  } else {
    checkAtlasTarget(env, options);
  }
  return uri;
}

async function run(args, env) {
  const [action, mode, id, confirmation] = args;
  const { EXPECTED_DB_NAME: name, STORE_ENV: environment, BACKUP_DIR: directory } = env;
  if (!['local', 'staging', 'production'].includes(environment) || !name) throw new Error('INVALID_TARGET');
  if (action === 'verify' || action === 'restore') {
    if (args.length !== 2 || !mode.endsWith('.mcb')) throw new Error('INVALID_ARGUMENTS');
    const data = await readBackup(mode, backupKey(env), environment, name);
    if (action === 'verify') return summary(data);
    // Recovery never uses the application connection, even when it is set.
    const client = new mongoose.mongo.MongoClient(env.RESTORE_MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
    local(client.options);
    try {
      await client.connect();
      return await restore(client, data);
    } finally {
      await client.close();
    }
  }
  const write = action === 'migrate' && ['apply', 'rollback'].includes(mode);
  if (!['check', 'backup', 'migrate'].includes(action) ||
      (write ? args.length !== 4 || confirmation !== name : args.length !== 1)) {
    throw new Error('INVALID_ARGUMENTS');
  }
  try {
    await connectDatabase(target(env));
    const db = mongoose.connection.db;
    if (db.databaseName !== name) throw new Error('DATABASE_TARGET_MISMATCH');
    if (action === 'check') return await databaseStatus();
    if (!write && action === 'migrate') return await migrate(db);
    const snapshot = await backup(db, environment, directory, backupKey(env));
    if (!write) return snapshot;
    return { snapshot, migration: await migrate(db, mode, id) };
  } finally {
    await mongoose.disconnect();
  }
}

const messages = new Set([
  'INSECURE_TLS', 'INVALID_ARGUMENTS', 'DIRECT_LOOPBACK_REQUIRED', 'INVALID_TARGET', 'INVALID_LOCAL_TARGET',
  'DATABASE_TARGET_MISMATCH', 'INVALID_BACKUP_KEY', 'INVALID_BACKUP_DIR', 'INVALID_BACKUP',
  'BACKUP_TARGET_MISMATCH', 'BACKUP_TOO_LARGE', 'UNSUPPORTED_COLLECTION', 'MISSING_STORE_COLLECTIONS',
  'MIGRATION_TOO_LARGE', 'MIGRATION_CONFLICT', 'MIGRATION_HISTORY_MISMATCH', 'MIGRATION_OUT_OF_ORDER',
  'RESTORE_COUNT_MISMATCH', 'INVALID_BSON',
]);

async function main() {
  // Never combine a scheduled job's target with a shell's database credentials.
  const file = process.env.DB_OPERATIONS_FILE;
  const env = file ? parse(await fs.readFile(file)) : process.env;
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' || env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new Error('INSECURE_TLS');
  }
  console.log(JSON.stringify(await run(process.argv.slice(2), env)));
}

if (require.main === module) main().catch(error => {
  console.error('Database operation failed.', messages.has(error.message) ? error.message : diagnosticCode(error));
  process.exitCode = 1;
});

module.exports = { run, target };
