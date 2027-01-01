const { test, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { Writable } = require('node:stream');
const { mockAccounts } = require('../test-support/accounts');
process.env.CLOUDINARY_CLOUD_NAME = 'fixture';
process.env.CLOUDINARY_API_KEY = 'fixture';
process.env.CLOUDINARY_API_SECRET = randomBytes(32).toString('hex');
const { images: uploadCircuit } = require('../services/reliability');
const { uploader } = require('../config/cloudinary');

// One pixel in each supported format.
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVQI12P4//8/AAX+Av7czFnnAAAAAElFTkSuQmCC', 'base64');
const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==', 'base64');
const webp = Buffer.from('UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAgA0JaQAA3AA/vuUAAA=', 'base64');
const previousSecret = process.env.JWT_SECRET;
let server, base, headers, upload, destroy;

function uploadStream(complete) {
  return (options, finish) => new Writable({
    write(chunk, encoding, done) { done(); },
    final(done) {
      complete(options, finish);
      done();
    },
  });
}

function asset(options) {
  return {
    secure_url: 'https://example.test/' + options.public_id + '.webp',
    public_id: options.folder + '/' + options.public_id,
    format: 'webp',
    bytes: 123,
  };
}

before(async () => {
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  headers = { Authorization: 'Bearer ' + mockAccounts(mock).owner };
  upload = mock.method(uploader, 'upload_stream', uploadStream((options, finish) => {
    finish(null, asset(options));
  }));
  destroy = mock.method(uploader, 'destroy', async () => ({ result: 'ok' }));
  server = require('../app').listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port + '/api/upload/';
});
after(() => {
  server?.close();
  mock.restoreAll();
  if (previousSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousSecret;
});

function images(field, ...files) {
  const data = new FormData();
  for (const [bytes, type] of files) {
    data.append(field, new Blob([bytes], { type: 'image/' + type }), 'cake.' + type);
  }
  return data;
}

async function post(path, body, extraHeaders = {}) {
  const res = await fetch(base + path, { method: 'POST', headers: { ...headers, ...extraHeaders }, body });
  const result = await res.json();
  assert.equal(result.success, res.ok);
  return res.status;
}

test('only supported images reach the catalog upload stream, including a full batch', async () => {
  const count = upload.mock.callCount();
  assert.equal(await post('single', images('image', [png, 'png'])), 200);
  assert.equal(await post('multiple', images('images',
    [jpeg, 'jpeg'], [jpeg, 'jpg'], [webp, 'webp'], [png, 'png'], [png, 'png'])), 200);
  assert.equal(upload.mock.callCount(), count + 6);
  const options = upload.mock.calls.slice(count).map(call => call.arguments[0]);
  assert.equal(new Set(options.map(option => option.public_id)).size, 6);
  for (const option of options) {
    assert.equal(option.folder, 'bakery_catalog');
    assert.match(option.public_id, /^[a-f0-9-]{36}$/);
    assert.equal(option.overwrite, false);
    assert.equal(option.format, 'webp');
  }
});

test('rejects empty, malformed, mixed and oversized batches before starting any upload', async () => {
  const count = upload.mock.callCount();
  const extra = images('image', [png, 'png']);
  extra.append('extra', 'invalid');
  assert.equal(await post('single', extra), 400);
  assert.equal(await post('single', 'bad data', { 'Content-Type': 'multipart/form-data' }), 400);
  assert.equal(await post('single', new FormData()), 400);
  assert.equal(await post('single', images('image', [Buffer.alloc(0), 'png'])), 400);
  assert.equal(await post('multiple', images('images', ...Array(6).fill([png, 'png']))), 400);
  for (const invalid of [[Buffer.from('text'), 'png'], [png, 'jpeg'], [jpeg, 'webp'],
    [webp, 'png'], [png.subarray(0, 8), 'png'], [webp.subarray(0, 12), 'webp']]) {
    assert.equal(await post('multiple', images('images', [png, 'png'], invalid)), 415);
  }
  assert.equal(upload.mock.callCount(), count);
});

test('deletion is scoped to a valid catalog public ID', async () => {
  const remove = async id => {
    const res = await fetch(base + encodeURIComponent(id), { method: 'DELETE', headers });
    await res.json();
    return res.status;
  };
  for (const id of ['other/a', 'bakery_catalog/', 'bakery_catalog/../other', 'bakery_catalog/a%2Fb',
    'bakery_catalog/ /asset', 'bakery_catalog/a\\b', 'bakery_catalog/' + 'x'.repeat(256)]) {
    assert.equal(await remove(id), 400);
  }
  assert.equal(destroy.mock.callCount(), 0);
  const id = 'bakery_catalog/cake + gift';
  assert.equal(await remove(id), 200);
  assert.equal(destroy.mock.calls[0].arguments[0], id);
});

test('single and multiple uploads expose only the expected response fields', async () => {
  for (const [path, field] of [['single', 'image'], ['multiple', 'images']]) {
    const res = await fetch(base + path, {
      method: 'POST', headers, body: images(field, [png, 'png']),
    });
    assert.equal(res.status, 200);
    const result = asset(upload.mock.calls.at(-1).arguments[0]);
    const data = { imageUrl: result.secure_url, publicId: result.public_id };
    assert.deepEqual((await res.json()).data, field === 'image'
      ? { ...data, format: 'webp', bytes: 123 }
      : [data]);
  }
});

test('stream errors, provider errors and invalid metadata fail safely', { timeout: 5000 }, async t => {
  const log = t.mock.method(console, 'error', () => {});
  const before = destroy.mock.callCount();
  for (const implementation of [
    () => new Writable({ write(chunk, encoding, done) { done(new Error('private-marker')); } }),
    uploadStream((options, finish) => finish(new Error('private-marker'))),
    uploadStream((options, finish) => finish(null, {})),
    uploadStream((options, finish) => finish(null, { ...asset(options), existing: true })),
    uploadStream((options, finish) => finish(null, { ...asset(options), overwritten: true })),
    uploadStream((options, finish) => finish(null, { ...asset(options), public_id: 'bakery_catalog/other' })),
    uploadStream((options, finish) => finish(null, { ...asset(options), secure_url: 'http://example.test/cake' })),
  ]) {
    // Each provider fault exercises an independent request with a healthy circuit.
    uploadCircuit.reset();
    upload.mock.mockImplementationOnce(implementation);
    const res = await fetch(base + 'single', {
      method: 'POST', headers, body: images('image', [png, 'png']),
    });
    assert.equal(res.status, 502);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { success: false, message: 'Image upload failed. Please try again.' });
  }
  // Only the last upload confirmed a new asset with a matching ID.
  assert.equal(destroy.mock.callCount(), before + 1);
  assert.equal(destroy.mock.calls.at(-1).arguments[0], asset(upload.mock.calls.at(-1).arguments[0]).public_id);
  assert.doesNotMatch(JSON.stringify(log.mock.calls.map(call => call.arguments)), /private-marker/);
});

test('invalid provider format or byte count cannot escape or leave a new asset behind', async t => {
  t.mock.method(console, 'error', () => {});
  for (const metadata of [{ format: { debug: 'private-marker' } }, { format: 'jpg' },
    { bytes: 0 }, { bytes: -1 }, { bytes: '123' }, { bytes: 1.2 }]) {
    const before = destroy.mock.callCount();
    uploadCircuit.reset();
    upload.mock.mockImplementationOnce(uploadStream((options, finish) => {
      finish(null, { ...asset(options), ...metadata });
    }));
    const res = await fetch(base + 'single', {
      method: 'POST', headers, body: images('image', [png, 'png']),
    });
    assert.equal(res.status, 502);
    assert.doesNotMatch(await res.text(), /private-marker/);
    assert.equal(destroy.mock.callCount(), before + 1);
    assert.equal(destroy.mock.calls.at(-1).arguments[0], asset(upload.mock.calls.at(-1).arguments[0]).public_id);
  }
});

test('a failed stream cleans up an acknowledged asset even after the response', { timeout: 5000 }, async t => {
  const log = t.mock.method(console, 'error', () => {});
  const cleanup = t.mock.method(uploader, 'destroy', async () => { throw new Error('private-marker'); });
  for (const late of [false, true]) {
    uploadCircuit.reset();
    let acknowledge;
    const before = cleanup.mock.callCount();
    upload.mock.mockImplementationOnce((options, finish) => new Writable({
      write(chunk, encoding, done) { done(); },
      final(done) {
        acknowledge = () => finish(null, asset(options));
        if (!late) acknowledge();
        done(new Error('private-marker'));
      },
    }));
    assert.equal(await post('single', images('image', [png, 'png'])), 502);
    if (late) {
      assert.equal(cleanup.mock.callCount(), before);
      acknowledge();
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(cleanup.mock.callCount(), before + 1);
    assert.equal(cleanup.mock.calls.at(-1).arguments[0], asset(upload.mock.calls.at(-1).arguments[0]).public_id);
  }
  const records = log.mock.calls.map(call => JSON.parse(call.arguments[0]));
  assert.equal(records.filter(record => record.event === 'Catalog upload cleanup failed').length, 2);
  assert.doesNotMatch(JSON.stringify(records), /private-marker/);
});

test('failed batches await late uploads and clean up only newly created images', { timeout: 5000 }, async t => {
  const log = t.mock.method(console, 'error', () => {});
  const created = [];
  let index = 0;
  t.mock.method(uploader, 'upload_stream', uploadStream((options, finish) => {
    const result = asset(options);
    switch (index++) {
      case 0: return finish(new Error('private-marker'));
      case 1: return finish(null, { ...result, public_id: 'bakery_catalog/other' });
      case 2: return finish(null, { ...result, existing: true });
      case 3: created.push(result.public_id); return finish(null, result);
      default:
        created.push(result.public_id);
        setImmediate(() => finish(null, result));
    }
  }));
  const cleanup = t.mock.method(uploader, 'destroy', async id => {
    if (id === created[0]) throw new Error('private-marker');
    return { result: 'ok' };
  });
  assert.equal(await post('multiple', images('images', ...Array(5).fill([png, 'png']))), 502);
  assert.equal(created.length, 2);
  assert.deepEqual(cleanup.mock.calls.map(call => call.arguments[0]), created);
  const records = log.mock.calls.map(call => JSON.parse(call.arguments[0]));
  assert.ok(records.some(record => record.event === 'Catalog upload cleanup failed'));
  assert.doesNotMatch(JSON.stringify(records), /private-marker/);
});

test('catalog deletion distinguishes a missing image from a provider outage', async t => {
  t.mock.method(console, 'error', () => {});
  const url = base + encodeURIComponent('bakery_catalog/cake');
  destroy.mock.mockImplementationOnce(async () => ({ result: 'not found' }));
  assert.equal((await fetch(url, { method: 'DELETE', headers })).status, 400);
  destroy.mock.mockImplementationOnce(async () => { throw new Error('private-marker'); });
  const failure = await fetch(url, { method: 'DELETE', headers });
  assert.equal(failure.status, 502);
  assert.doesNotMatch(await failure.text(), /private-marker/);
});
