'use strict';

const mongoose = require('mongoose');

// One durable consumer per order event. No customer data or provider payload.
const schema = new mongoose.Schema({
  order: { type: mongoose.Schema.Types.ObjectId, required: true },
  event: { type: String, required: true },
  action: { type: String, required: true, enum: [
    'receipt', 'ticket', 'status', 'cancellation', 'stock', 'reminder', 'review', 'capture', 'refund',
  ] },
  status: String,
  requestId: String,
  method: String,
  role: String,
  createdAt: { type: Date, default: Date.now },
  dueAt: { type: Date, required: true },
  state: { type: String, default: 'queued', enum: ['queued', 'running', 'failed', 'done', 'skipped', 'resolved'] },
  lease: String,
  attempts: { type: Number, default: 0 },
  reason: String,
  history: { type: [new mongoose.Schema({
    at: Date, code: String, attempt: Number,
  }, { _id: false })], default: undefined },
  finishedAt: Date,
}, { versionKey: false });

schema.index({ order: 1, event: 1, action: 1 }, { unique: true });
schema.index({ state: 1, dueAt: 1, _id: 1 });
// Only successful and superseded work expires. Never delete outstanding failures.
schema.index({ finishedAt: 1 }, { expireAfterSeconds: 7 * 86400 });

module.exports = mongoose.model('Job', schema);
