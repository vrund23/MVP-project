'use strict';

// Round-trip through integer paise. Some exact rupee prices such as 1.15 do
// not multiply by 100 cleanly, but values below one paise must not be rounded.
function toPaise(value) {
  if (!Number.isFinite(value) || value < 0) return null;
  const paise = Math.round(value * 100);
  return Number.isSafeInteger(paise) && paise / 100 === value ? paise : null;
}

module.exports = { toPaise };
