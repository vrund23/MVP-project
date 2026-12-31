'use strict';

const { createHash } = require('node:crypto');
const { transaction } = require('./backup');

// Append versions in order. Never edit a released migration. Limit the size
// of a single change so its rollback information fits in one history record.
const versions = [{
  id: '001-user-auth-version',
  async plan(db, session) {
    const rows = await db.collection('users').find({ authVersion: { $exists: false } },
      { session, projection: { _id: 1 } }).limit(10001).toArray();
    if (rows.length > 10000) throw new Error('MIGRATION_TOO_LARGE');
    return rows.map(row => row._id);
  },
  async change(db, session, ids, down) {
    const filter = { _id: { $in: ids }, authVersion: down ? 0 : { $exists: false } };
    const update = down ? { $unset: { authVersion: '' } } : { $set: { authVersion: 0 } };
    const result = await db.collection('users').updateMany(filter, update, { session });
    // Never undo a subsequent password change or partial set of users.
    if (result.modifiedCount !== ids.length) throw new Error('MIGRATION_CONFLICT');
  },
}];

const checksum = version => createHash('sha256')
  .update([version.id, version.plan, version.change].join('\n').replaceAll('\r\n', '\n')).digest('hex');

// History is append-only. A unique sequence number serializes concurrent runs.
// Both the data change and history entry commit or abort together.
async function migrate(db, direction = 'plan', id) {
  if (!['plan', 'apply', 'rollback'].includes(direction)) throw new Error('INVALID_MIGRATION');
  const history = db.collection('schema_migrations');
  return db.client.withSession(session => session.withTransaction(async () => {
    const entries = await history.find({}, { session }).sort({ _id: 1 }).toArray();
    const applied = [];
    for (const [seq, entry] of entries.entries()) {
      const previous = entry.direction === 'rollback';
      const version = versions[applied.length - Number(previous)];
      if (!version || !['apply', 'rollback'].includes(entry.direction) || entry._id !== seq + 1 ||
          entry.id !== version.id || entry.checksum !== checksum(version)) throw new Error('MIGRATION_HISTORY_MISMATCH');
      if (previous) applied.pop();
      else applied.push(entry);
    }
    const pending = versions[applied.length];
    const latest = applied.at(-1);
    if (direction === 'plan') {
      return { applied: applied.map(item => item.id), pending: versions.slice(applied.length).map(v => v.id),
        nextAffected: pending ? (await pending.plan(db, session)).length : 0 };
    }
    const down = direction === 'rollback';
    if (!down && applied.some(item => item.id === id)) return { id, status: 'already applied' };
    const version = down ? versions[applied.length - 1] : pending;
    if (!version || version.id !== id) throw new Error('MIGRATION_OUT_OF_ORDER');
    const ids = down ? latest.ids : await version.plan(db, session);
    await history.insertOne({ _id: entries.length + 1, id, direction, at: new Date(),
      checksum: checksum(version), ...(down ? {} : { ids }) }, { session });
    if (ids.length) await version.change(db, session, ids, down);
    return { id, direction, affected: ids.length };
  }, transaction));
}

module.exports = { migrate };
