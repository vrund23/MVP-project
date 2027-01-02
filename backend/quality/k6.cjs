const { test } = require('node:test');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const fixture = require('../test-support/storeFixture');

test('bounded catalog rush against a disposable database', async (t) => {
  require('../logger').setLevel('error');
  const { base } = await fixture(t);
  const { stdout } = await promisify(execFile)(
    'k6',
    [
      'run',
      '--quiet',
      '--no-usage-report',
      '--no-color',
      '--address',
      '',
      '-e',
      'PORT=' + new URL(base).port,
      require.resolve('./catalog.k6.mjs'),
    ],
    { timeout: 40000, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot || '' } },
  );
  t.diagnostic(stdout);
});
