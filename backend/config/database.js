'use strict';

const mongoose = require('mongoose');
const { databaseUri } = require('./environment');

// A standalone server also answers ping and can report itself as writable.
// Checkout, cancellation and catalog edits require sessions on a replica set or mongos.
async function databaseStatus() {
  const connection = mongoose.connection;
  if (connection.readyState !== 1) return { ready: false };
  // The MongoDB 7.9 driver ignores timeoutMS. Cancel a stalled probe before
  // Render's five-second HTTP deadline, including time spent waiting for a socket.
  const hello = await connection.db.command({ hello: 1 }, { signal: AbortSignal.timeout(2000) });
  const ready = hello.isWritablePrimary === true && hello.logicalSessionTimeoutMinutes != null &&
    (Boolean(hello.setName) || hello.msg === 'isdbgrid');
  const { minPoolSize, maxPoolSize, waitQueueTimeoutMS } = connection.getClient().options;
  return {
    ready,
    topology: hello.setName ? 'replicaSet' : hello.msg === 'isdbgrid' ? 'router' : 'standalone',
    advertisedMembers: hello.hosts?.length,
    pool: { minPoolSize, maxPoolSize, waitQueueTimeoutMS },
  };
}

async function databaseReady() {
  return (await databaseStatus()).ready;
}

async function connectDatabase(uri) {
  await mongoose.connect(databaseUri(uri), {
    // Transactions require primary reads. Secondary preferences can also cause
    // Mongoose to silently skip collection and unique index initialization.
    readPreference: 'primary',
    // Acknowledge replicated writes and let the driver retry eligible operations
    // on primary elections. Never retry a whole HTTP checkout here.
    writeConcern: { w: 'majority' },
    retryWrites: true,
    retryReads: true,
    maxPoolSize: 10,
    minPoolSize: 2,
    waitQueueTimeoutMS: 5000,
    serverSelectionTimeoutMS: 5000,
    socketTimeoutMS: 45000,
    bufferCommands: false,
  });
  if (!await databaseReady()) {
    throw Object.assign(new Error('MongoDB must support transactions.'), {
      code: 'WRITABLE_REPLICA_SET_OR_MONGOS_REQUIRED',
    });
  }
}

module.exports = { connectDatabase, databaseReady, databaseStatus };
