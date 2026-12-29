'use strict';

const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const { connectDatabase } = require('../config/database');

// No deployment URI or replica discovery. The application connection check must
// confirm a writable replica set before any fixture is created.
async function testDatabase(t, { secondaryPreferred = false } = {}) {
  const value = process.env.AUTH_TEST_PORT;
  if (!/^[1-9]\d{0,4}$/.test(value) || Number(value) > 65535) {
    throw new Error('Set AUTH_TEST_PORT to the TCP port of a disposable local MongoDB replica set.');
  }
  const name = 'store_test_' + randomUUID();
  const uri = 'mongodb://127.0.0.1:' + value + '/' + name + '?directConnection=true';
  const connection = mongoose.connection;
  let ready = false;
  t.after(async () => {
    try {
      if (ready && connection.name === name && connection.host === '127.0.0.1' && connection.port === Number(value)) {
        await connection.dropDatabase();
      }
    } finally {
      await mongoose.disconnect();
    }
  });
  await connectDatabase(uri + (secondaryPreferred ? '&readPreference=secondaryPreferred' : ''));
  ready = true;
  return uri;
}

module.exports = { testDatabase };
