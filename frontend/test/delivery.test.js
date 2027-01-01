import assert from 'node:assert/strict';
import { test } from 'node:test';
import { directionsUrl, zoneDraft, zonePayload } from '../src/delivery.js';
import { createCheckout } from '../src/checkout.js';
import { api } from '../src/api.js';

const zone = {
  name: 'Local', enabled: true, pincodes: '411001, 411002\n411003',
  fee: '35.25', minimum: '150', freeFrom: '750.5',
};

test('zone editor round trips exact paise and rejects ambiguous input', () => {
  const [result] = zonePayload([zone]);
  assert.deepEqual(result, {
    name: 'Local', enabled: true, pincodes: ['411001', '411002', '411003'],
    feePaise: 3525, minimumPaise: 15000, freeFromPaise: 75050,
  });
  assert.deepEqual(zonePayload([zoneDraft(result)]), [result]);
  assert.deepEqual(zonePayload([{ ...zone, fee: '0', minimum: '', freeFrom: '' }]),
    [{ ...result, feePaise: 0, minimumPaise: 0, freeFromPaise: null }]);
  for (const patch of [{ fee: '15.001' }, { fee: '-1' }, { fee: '1e3' }, { fee: '' },
    { pincodes: '' }, { pincodes: '12345' }, { name: ' ' }, { freeFrom: '100' }]) {
    assert.throws(() => zonePayload([{ ...zone, ...patch }]));
  }
  assert.throws(() => zonePayload([zone, { ...zone, enabled: false }]), /only once/);
});

test('directions share just the encoded destination on a fixed maps origin', () => {
  const url = new URL(directionsUrl({ street: '11 Road & Court #2', city: 'Pune', pincode: '411001',
    recipientName: 'Private Name', recipientPhone: '0000000000' }));
  assert.equal(url.origin, 'https://www.google.com');
  assert.deepEqual([...url.searchParams], [['api', '1'], ['destination', '11 Road & Court #2, Pune, 411001, India']]);
});

test('changed fee reuses an uncertain checkout key, changed address creates a fresh one', async t => {
  const keys = [];
  t.mock.method(api, 'createOrder', async (_, key) => { keys.push(key); throw new Error('timeout'); });
  const checkout = createCheckout('customer');
  const submit = (feePaise, pincode) => checkout.place({
    items: [], deliveryQuote: { feePaise }, fulfillment: { shippingAddress: { pincode } },
  });
  await assert.rejects(submit(1500, '411001'));
  await assert.rejects(submit(2500, '411001'));
  await assert.rejects(submit(2500, '411002'));
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[0], keys[2]);
});
