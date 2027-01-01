'use strict';

// Apply the same JSON rules to plain objects, lean reads and Mongoose documents.
const privateKeys = new Set(['__v', 'password', 'passwordHash', 'ownerPasscode', 'razorpay_signature',
  'authVersion', 'mfaSecret', 'lastStep', 'recoveryHashes', 'challenge', 'refreshHash',
  'checkoutKey', 'checkoutFingerprint', 'gatewayAttempt']);
const reservedKeys = new Set(['__proto__', 'constructor', 'prototype']);

function unsafeKey(key) {
  return reservedKeys.has(key) || key.startsWith('$') || key.includes('.');
}

function readJson(key, value) {
  // Reject invalid fields instead of silently dropping part of a submitted record.
  if (unsafeKey(key)) {
    throw new SyntaxError('Unsupported JSON field');
  }
  // A valid JSON exponent can overflow JavaScript's number range.
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new SyntaxError('Number out of range');
  }
  return value;
}

function writeJson(key, value) {
  if (privateKeys.has(key)) return undefined;
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new TypeError('Cannot serialize a non-finite number');
  }
  return value;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function textFields(value, names) {
  return isObject(value) && names.every(name =>
    value[name] === undefined || typeof value[name] === 'string'
  );
}

// A calendar date uses UTC midnight. Timestamps must identify their time zone.
function parseDeliveryDate(value) {
  if (typeof value !== 'string') return null;
  const iso = /^(\d{4}-\d{2}-\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;
  const match = iso.exec(value);
  if (!match) return null;
  // Date otherwise rolls a nonexistent day into the following month.
  const day = new Date(match[1]);
  if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== match[1]) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

module.exports = { unsafeKey, readJson, writeJson, isObject, textFields, parseDeliveryDate };
