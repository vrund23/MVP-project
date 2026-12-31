'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes, randomUUID, createCipheriv, createDecipheriv } = require('node:crypto');
const { mongo: { BSON } } = require('mongoose');

// Small-store logical snapshots. Refuse oversize exports instead of silently
// truncating orders or exhausting memory on the API host.
const limit = 64 * 1024 * 1024;
const format = Buffer.from('MCC1');
const persistent = name => !name.startsWith('system.') && !['sessions', 'jobs'].includes(name);
const transaction = { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } };

function backupKey(env) {
  const value = env.BACKUP_ENCRYPTION_KEY;
  if (!/^[0-9a-f]{64}$/.test(value || '') ||
      [env.MFA_ENCRYPTION_KEY, env.JWT_SECRET, env.OWNER_REGISTER_SECRET].includes(value)) {
    throw new Error('INVALID_BACKUP_KEY');
  }
  return Buffer.from(value, 'hex');
}

async function snapshot(db, environment) {
  const collections = (await db.listCollections().toArray()).filter(c => persistent(c.name));
  if (!['products', 'users', 'orders'].every(name => collections.some(c => c.name === name))) {
    throw new Error('MISSING_STORE_COLLECTIONS');
  }
  // Index metadata cannot be read inside a transaction. Schedule DDL separately.
  const schema = [];
  for (const { name, type, options } of collections) {
    if (type !== 'collection' || Object.keys(options || {}).length) throw new Error('UNSUPPORTED_COLLECTION');
    const indexes = (await db.collection(name).indexes()).filter(i => i.name !== '_id_')
      .map(({ v, ns, ...index }) => index);
    schema.push({ name, indexes });
  }
  return db.client.withSession(session => session.withTransaction(async () => {
    const tables = [];
    let bytes = 0;
    for (const table of schema) {
      const documents = [];
      const projection = table.name === 'users' ? { challenge: 0 } : undefined;
      // Raw BSON retains ObjectIds, dates and the original numeric types.
      const cursor = db.collection(table.name).find({}, { session, raw: true, projection, batchSize: 100 });
      for await (const raw of cursor) {
        if (!Buffer.isBuffer(raw)) throw new Error('INVALID_BSON');
        bytes += raw.length;
        if (bytes > limit) throw new Error('BACKUP_TOO_LARGE');
        documents.push(raw.toString('base64'));
      }
      tables.push({ ...table, documents });
    }
    return { database: db.databaseName, environment, createdAt: new Date().toISOString(), tables };
  }, transaction));
}

function encode(data, key) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(format);
  const body = cipher.update(JSON.stringify(data), 'utf8');
  const end = cipher.final();
  return Buffer.concat([format, nonce, cipher.getAuthTag(), body, end]);
}

async function readBackup(file, key, environment, database) {
  const size = (await fs.stat(file)).size;
  if (size <= 32 || size > 2 * limit) throw new Error('INVALID_BACKUP');
  const buffer = await fs.readFile(file);
  if (!buffer.subarray(0, 4).equals(format)) throw new Error('INVALID_BACKUP');
  const decipher = createDecipheriv('aes-256-gcm', key, buffer.subarray(4, 16));
  decipher.setAAD(format);
  decipher.setAuthTag(buffer.subarray(16, 32));
  let bytes;
  try {
    bytes = Buffer.concat([decipher.update(buffer.subarray(32)), decipher.final()]);
  } catch {
    throw new Error('INVALID_BACKUP');
  }
  const data = JSON.parse(bytes.toString('utf8'));
  if (data.environment !== environment || data.database !== database) throw new Error('BACKUP_TARGET_MISMATCH');
  for (const { name, documents } of data.tables) {
    if (!persistent(name)) throw new Error('INVALID_BACKUP');
    for (const doc of documents) BSON.deserialize(Buffer.from(doc, 'base64'));
  }
  return data;
}

function summary(data) {
  return { createdAt: data.createdAt, counts: Object.fromEntries(data.tables.map(t => [t.name, t.documents.length])) };
}

async function backup(db, environment, directory, key) {
  if (!directory || !path.isAbsolute(directory)) throw new Error('INVALID_BACKUP_DIR');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const data = await snapshot(db, environment);
  const name = 'mcc-' + data.createdAt.replace(/[:.]/g, '-') + '-' + randomUUID() + '.mcb';
  const file = path.join(directory, name);
  const temp = file + '.partial';
  await fs.writeFile(temp, encode(data, key), { mode: 0o600, flag: 'wx', flush: true });
  try {
    const checked = await readBackup(temp, key, environment, db.databaseName);
    await fs.rename(temp, file);
    return { file: name, ...summary(checked) };
  } catch (error) {
    await fs.unlink(temp);
    throw error;
  }
}

// Always allocate an isolated recovery database. Never accept an existing
// target name and never replace a live database or restore login sessions.
async function restore(client, data) {
  const target = 'mcc_restore_' + randomUUID().replaceAll('-', '');
  const db = client.db(target);
  for (const table of data.tables) {
    const collection = await db.createCollection(table.name);
    if (table.indexes.length) await collection.createIndexes(table.indexes);
    for (let i = 0; i < table.documents.length; i += 100) {
      const rows = table.documents.slice(i, i + 100).map(doc =>
        BSON.deserialize(Buffer.from(doc, 'base64'), { promoteValues: false }));
      await collection.insertMany(rows, { writeConcern: { w: 'majority' } });
    }
    if (await collection.countDocuments() !== table.documents.length) throw new Error('RESTORE_COUNT_MISMATCH');
  }
  return { target, ...summary(data) };
}

module.exports = { backupKey, backup, readBackup, restore, summary, transaction };
