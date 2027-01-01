// Decimal strings in the editor, integer paise on the wire.
function paise(value, label) {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!match) throw new Error(`Enter ${label} in rupees with up to two decimal places.`);
  const result = Number(match[1] + (match[2] || '').padEnd(2, '0'));
  if (!Number.isSafeInteger(result) || Math.round(result / 100 * 100) !== result) {
    throw new Error('This amount is too large.');
  }
  return result;
}

export function zoneDraft(zone) {
  return {
    name: zone.name, pincodes: zone.pincodes.join(', '), enabled: zone.enabled,
    fee: String(zone.feePaise / 100), minimum: String(zone.minimumPaise / 100),
    freeFrom: zone.freeFromPaise === null ? '' : String(zone.freeFromPaise / 100),
  };
}

export function zonePayload(drafts) {
  const pins = new Set();
  return drafts.map(row => {
    const name = row.name.trim();
    const pincodes = row.pincodes.trim().split(/[,\s]+/).filter(Boolean);
    if (!name || !pincodes.length) throw new Error('Give every zone a name and at least one PIN code.');
    for (const pin of pincodes) {
      if (!/^[1-9]\d{5}$/.test(pin)) throw new Error(`Check the six-digit PIN codes for ${name}.`);
      if (pins.has(pin)) throw new Error(`PIN ${pin} appears twice. Use each PIN only once.`);
      pins.add(pin);
    }
    const feePaise = paise(row.fee, 'the delivery fee');
    const minimumPaise = paise(row.minimum || '0', 'the minimum order');
    const freeFromPaise = row.freeFrom.trim() ? paise(row.freeFrom, 'the free delivery threshold') : null;
    if (freeFromPaise !== null && freeFromPaise < minimumPaise) {
      throw new Error(`Free delivery in ${name} cannot start below the minimum order.`);
    }
    return { name, pincodes, enabled: row.enabled, feePaise, minimumPaise, freeFromPaise };
  });
}

export function directionsUrl({ street, city, pincode }) {
  const destination = [street, city, pincode, 'India'].join(', ');
  return 'https://www.google.com/maps/dir/?' + new URLSearchParams({ api: '1', destination });
}
