'use strict';

const mongoose = require('mongoose');

// TTL cleanup is asynchronous. Every read must also check both deadlines.
const schema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  role: { type: String, enum: ['customer', 'owner'], required: true },
  version: { type: Number, required: true },
  refreshHash: { type: String, required: true, unique: true, select: false },
  deadline: { type: Date, required: true },
  expiresAt: { type: Date, required: true, expires: 0 },
});

module.exports = mongoose.model('Session', schema);
