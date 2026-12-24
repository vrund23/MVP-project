'use strict';

// India Standard Time has a fixed UTC offset. Preserve the submitted instant,
// but evaluate the selected day, slot and owner filters on the bakery calendar.
const HOUR = 3600000;
const DAY = 24 * HOUR;
const offset = 5.5 * HOUR;
const slotHours = Object.freeze({ morning_10_13: 10, afternoon_14_17: 14, evening_18_21: 18 });

function bakeryMidnight(date) {
  return Math.floor((date.getTime() + offset) / DAY) * DAY - offset;
}

function validPhone(value) {
  // Local mobile, optional trunk prefix or Indian country code. Keep leading zeros.
  return typeof value === 'string' && /^(?:0|\+?91)?\d{10}$/.test(value.trim().replace(/[ -]/g, ''));
}

function validEmail(value) {
  // One mailbox, never a recipient list. No display names, whitespace or empty labels.
  if (typeof value !== 'string' || value.length > 254 || /[\x00-\x1f\x7f]/.test(value) ||
      !/^[^\s@,;:<>\[\]"()\\]+@[^\s@]+$/.test(value)) return false;
  const [local, domain] = value.split('@');
  const labels = domain.split('.');
  return local.length <= 64 && local.split('.').every(Boolean) && labels.length > 1 &&
    labels.every(label => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label));
}

module.exports = { HOUR, DAY, slotHours, bakeryMidnight, validPhone, validEmail };
