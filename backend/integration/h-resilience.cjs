const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Writable } = require('node:stream');
const mongoose = require('mongoose');
const fixture = require('../test-support/storeFixture');
const { connectDatabase } = require('../config/database');

test('lost database removes readiness, then the same order and session recover after reconnect', async (t) => {
  const { uri, base, buyer, products, Order } = await fixture(t);
  const headers = { Authorization: 'Bearer ' + buyer.token };
  const placed = await fetch(base + '/orders', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      items: [{ productId: products[1].id, variantId: products[1].variants[0].variantId, quantity: 1 }],
      fulfillment: { method: 'pickup', timeSlot: 'afternoon_14_17', deliveryDate: '2099-09-01' },
      paymentMethod: 'cod',
    }),
  });
  assert.equal(placed.status, 201);
  const id = (await placed.json()).data._id;
  await mongoose.disconnect();
  try {
    const res = await fetch(base + '/ready', { signal: AbortSignal.timeout(4000) });
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { success: false, status: 'unavailable' });
    assert.equal((await fetch(base + '/health')).status, 200);
  } finally {
    await connectDatabase(uri);
  }
  assert.equal((await fetch(base + '/ready')).status, 200);
  const result = await fetch(base + '/orders/' + id, { headers });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).data._id, id);
  assert.equal(await Order.countDocuments(), 1);
});

test('Cloudinary outage opens the upload circuit and a successful probe restores uploads', async (t) => {
  const config = require('../config/cloudinary');
  const { images } = require('../services/reliability');
  const previous = config.uploader;
  const originalClock = images.clock;
  let now = 1000,
    calls = 0;
  images.clock = () => now;
  const uploader = {
    upload_stream(options, done) {
      calls++;
      return new Writable({
        write(chunk, encoding, cb) {
          cb();
        },
        final(cb) {
          if (calls <= 3) done(new Error('synthetic upstream fault'));
          else
            done(null, {
              public_id: options.folder + '/' + options.public_id,
              secure_url: 'https://example.test/cake.webp',
              format: 'webp',
              bytes: 10,
            });
          cb();
        },
      });
    },
  };
  // The other tests already loaded the Express app. Reload only the adapter with the synthetic client.
  const path = require.resolve('../services/uploadService');
  const cached = require.cache[path];
  t.after(() => {
    images.reset();
    images.clock = originalClock;
    config.uploader = previous;
    if (cached) require.cache[path] = cached;
    else delete require.cache[path];
  });
  config.uploader = uploader;
  delete require.cache[path];
  const { uploadImages } = require(path);
  const upload = () => uploadImages([Buffer.from('fixture')]);
  for (let i = 0; i < 3; i++) await assert.rejects(upload(), { status: 502 });
  await assert.rejects(upload(), { status: 503 });
  assert.equal(calls, 3);
  now += 31000;
  assert.equal((await upload())[0].format, 'webp');
  assert.equal(calls, 4);
  assert.equal(images.until, 0);
});
