'use strict';

const mongoose = require('mongoose');

const zone = new mongoose.Schema({
  name: { type: String, required: true },
  pincodes: [String],
  enabled: { type: Boolean, required: true },
  feePaise: { type: Number, required: true },
  minimumPaise: { type: Number, required: true },
  freeFromPaise: { type: Number, default: null },
}, { _id: false });

// One versioned document lets the owner move PINs between zones atomically.
const schema = new mongoose.Schema({
  _id: String,
  revision: { type: Number, required: true },
  zones: [zone],
}, { versionKey: false });

module.exports = mongoose.model('DeliverySettings', schema);
