'use strict';

const Settings = require('../models/DeliverySettings');
const ServiceError = require('./ServiceError');
const { isObject } = require('../serialization');
const { toPaise } = require('../money');

const store = 'store';
const conflict = () => new ServiceError(409, 'Delivery zones changed. Reload the saved zones before editing again.');
const validPin = value => typeof value === 'string' && /^[1-9]\d{5}$/.test(value);
const amount = value => Number.isSafeInteger(value) && value >= 0 && toPaise(value / 100) === value;
const fields = ['name', 'pincodes', 'enabled', 'feePaise', 'minimumPaise', 'freeFromPaise'];

function validate(input) {
  if (!isObject(input) || Object.keys(input).some(k => !['revision', 'zones'].includes(k)) ||
      !Number.isSafeInteger(input.revision) || input.revision < 0 || !Array.isArray(input.zones)) {
    throw new ServiceError(400, 'Provide the saved revision and a list of delivery zones.');
  }
  const pins = new Set();
  return input.zones.map(zone => {
    if (!isObject(zone) || Object.keys(zone).some(k => !fields.includes(k)) ||
        typeof zone.name !== 'string' || !zone.name.trim() || zone.name.length > 60 ||
        typeof zone.enabled !== 'boolean' || !Array.isArray(zone.pincodes) || !zone.pincodes.length) {
      throw new ServiceError(400, 'Each zone needs a name, enabled setting and at least one PIN code.');
    }
    for (const pin of zone.pincodes) {
      if (!validPin(pin)) throw new ServiceError(400, 'Enter six-digit Indian PIN codes beginning with 1–9.');
      if (pins.has(pin)) throw new ServiceError(400, 'Each PIN code can appear only once, including in paused zones.');
      pins.add(pin);
    }
    if (!amount(zone.feePaise) || !amount(zone.minimumPaise) ||
        (zone.freeFromPaise !== null && (!amount(zone.freeFromPaise) || zone.freeFromPaise < zone.minimumPaise))) {
      throw new ServiceError(400, 'Use valid non-negative amounts. Free delivery cannot start below the minimum order.');
    }
    return { ...zone, name: zone.name.trim() };
  });
}

async function read(session = null) {
  return await Settings.findById(store, '-_id', { session }).lean() || { revision: 0, zones: [] };
}

async function save(input) {
  const zones = validate(input);
  try {
    const saved = await Settings.findOneAndUpdate(
      { _id: store, revision: input.revision },
      { $set: { zones }, $inc: { revision: 1 } },
      { upsert: input.revision === 0, returnDocument: 'after', runValidators: true },
    ).lean();
    if (!saved) throw conflict();
    return { revision: saved.revision, zones: saved.zones };
  } catch (error) {
    if (error.code === 11000) throw conflict();
    throw error;
  }
}

async function quote(pincode, itemsPaise, session) {
  if (!validPin(pincode)) throw new ServiceError(400, 'Enter a valid six-digit Indian PIN code.');
  const { zones } = await read(session);
  const zone = zones.find(z => z.enabled && z.pincodes.includes(pincode));
  if (!zone) throw new ServiceError(422, 'Delivery is unavailable for this PIN code. Choose pickup or another address.');
  const { minimumPaise, freeFromPaise } = zone;
  if (itemsPaise < minimumPaise) {
    throw new ServiceError(422, 'Minimum order for this PIN code is ₹' + minimumPaise / 100 + '. Add items or choose pickup.');
  }
  const feePaise = freeFromPaise !== null && itemsPaise >= freeFromPaise ? 0 : zone.feePaise;
  if (!amount(itemsPaise) || !amount(feePaise) || !amount(itemsPaise + feePaise)) {
    throw new ServiceError(400, 'Invalid delivery price.');
  }
  return { itemsPaise, feePaise, freeFromPaise };
}

module.exports = { read, save, quote, validPin };
