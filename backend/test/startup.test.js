'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');

function run(entry, settings) {
  const env = { ...settings };
  if (process.env.NODE_V8_COVERAGE) env.NODE_V8_COVERAGE = process.env.NODE_V8_COVERAGE;
  const result = spawnSync(process.execPath, [
    '--require', require.resolve('../test-support/cli.cjs'), require.resolve(entry),
  ], { env, encoding: 'utf8', timeout: 10000 });
  assert.ifError(result.error);
  return result;
}

test('the configuration command rejects a shared owner key and accepts disabled registration', () => {
  const JWT_SECRET = randomUUID();
  const MONGODB_URI = 'mongodb://127.0.0.1:1/fixture';
  for (const OWNER_REGISTER_SECRET of [JWT_SECRET, '']) {
    const result = run('../config/environment', { JWT_SECRET, OWNER_REGISTER_SECRET, MONGODB_URI });
    assert.equal(result.status, OWNER_REGISTER_SECRET ? 1 : 0);
    if (OWNER_REGISTER_SECRET) assert.match(result.stderr, /INVALID_OWNER_REGISTER_SECRET/);
    else assert.match(result.stdout, /Configuration check passed/);
    for (const value of [JWT_SECRET, MONGODB_URI]) assert.ok(!(result.stdout + result.stderr).includes(value));
  }
});

test('server and seeder reject missing settings with a single safe diagnostic', () => {
  for (const [entry, code] of [['../server', 'INVALID_JWT_SECRET'], ['../seeder', 'MISSING_MONGODB_URI']]) {
    const result = run(entry, { JWT_SECRET: 'private-marker' });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /private-marker|mongodb:|\.js:/);
    const record = JSON.parse(result.stderr);
    assert.equal(record.level, 'error');
    assert.equal(record.code, code);
  }
});

test('seeder refuses hosted targets before attempting a database connection', () => {
  const remote = run('../seeder', { MONGODB_URI: 'mongodb+srv://cluster.example.mongodb.net/bakery' });
  assert.equal(remote.status, 1);
  assert.equal(JSON.parse(remote.stderr).event, 'Catalog seeding requires a direct local connection');
  for (const env of [{ RENDER: 'true' }, { NODE_ENV: 'production' }, { STORE_ENV: 'staging' }]) {
    const result = run('../seeder', env);
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stderr).event, 'Hosted catalog seeding disabled');
  }
});
