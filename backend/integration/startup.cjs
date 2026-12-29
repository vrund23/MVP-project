'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { createInterface } = require('node:readline');
const mongoose = require('mongoose');
const { testDatabase } = require('../test-support/database');

test('repeated seeding preserves the catalog and the running API has the required indexes', async t => {
  const uri = await testDatabase(t);
  const args = ['--require', require.resolve('../test-support/cli.cjs')];
  // Inherit only the optional Node coverage output directory. All settings are synthetic.
  const env = { MONGODB_URI: uri };
  if (process.env.NODE_V8_COVERAGE) env.NODE_V8_COVERAGE = process.env.NODE_V8_COVERAGE;

  const catalog = require('../data/catalog.json');
  for (const expected of [catalog.length, 0]) {
    const seed = spawnSync(process.execPath, [...args, require.resolve('../seeder')], {
      env, encoding: 'utf8', timeout: 15000,
    });
    assert.equal(seed.status, 0, seed.stderr);
    assert.equal(JSON.parse(seed.stdout).count, expected);
    assert.equal(await mongoose.connection.db.collection('products').countDocuments(), catalog.length);
  }

  const child = spawn(process.execPath, [...args, require.resolve('../server')], {
    env: { ...env, NODE_ENV: 'test', PORT: '0', JWT_SECRET: randomUUID() },
    timeout: 20000,
  });
  const done = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await done;
  });
  let diagnostics = '';
  child.stderr.on('data', chunk => { diagnostics += chunk; });
  const lines = createInterface({ input: child.stdout });
  const [line] = await Promise.race([once(lines, 'line'), done.then(() => {
    throw new Error('API stopped before listening.');
  })]);
  const { event, port } = JSON.parse(line);
  assert.equal(event, 'Server running');
  assert.ok(Number.isInteger(port) && port > 0);
  const base = 'http://127.0.0.1:' + port;
  const ready = await fetch(base + '/api/ready', { signal: AbortSignal.timeout(5000) });
  assert.equal(ready.status, 200);
  assert.equal((await ready.json()).status, 'ready');
  const indexes = async name => mongoose.connection.db.collection(name).indexes();
  assert.ok((await indexes('users')).some(index => index.name === 'one_owner' && index.unique));
  assert.ok((await indexes('orders')).some(index => index.key.checkoutKey && index.unique));
  assert.ok((await indexes('products')).some(index => index.key.category));
  child.kill('SIGTERM');
  const [code] = await done;
  // Windows terminates the child directly instead of delivering SIGTERM to JS.
  if (process.platform !== 'win32') assert.equal(code, 0);
  assert.ok(!diagnostics.includes(uri));
});
