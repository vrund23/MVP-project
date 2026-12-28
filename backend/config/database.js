'use strict';

const mongoose = require('mongoose');

// A standalone server also answers ping and can report itself as writable.
// Checkout, cancellation and catalog edits require sessions on a replica set or mongos.
async function databaseReady() {
  const connection = mongoose.connection;
  if (connection.readyState !== 1) return false;
  const hello = await connection.db.command({ hello: 1 }, { timeoutMS: 2000 });
  return hello.isWritablePrimary === true && hello.logicalSessionTimeoutMinutes != null &&
    (Boolean(hello.setName) || hello.msg === 'isdbgrid');
}

async function connectDatabase(uri = process.env.MONGODB_URI) {
  if (!uri?.trim()) {
    throw Object.assign(new Error('Set MONGODB_URI.'), { code: 'MISSING_MONGODB_URI' });
  }
  await mongoose.connect(uri, {
    // Transactions require primary reads. Secondary preferences can also cause
    // Mongoose to silently skip collection and unique index initialization.
    readPreference: 'primary',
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

module.exports = { connectDatabase, databaseReady };