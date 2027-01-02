const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const fixture = require('../test-support/storeFixture');
test('sessions work across clean API restarts with no local environment file', async (t) => {
  const { uri, buyer } = await fixture(t);
  for (let round = 0; round < 2; round++) {
    const child = spawn(
      process.execPath,
      ['--require', require.resolve('../test-support/cli.cjs'), require.resolve('../server')],
      {
        env: {
          NODE_ENV: 'test',
          PORT: '0',
          MONGODB_URI: uri,
          JWT_SECRET: process.env.JWT_SECRET,
          JOB_WORKER: 'external',
        },
        timeout: 18000,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    const closed = once(child, 'close');
    try {
      const lines = createInterface({ input: child.stdout });
      const [line] = await Promise.race([
        once(lines, 'line'),
        closed.then(() => {
          throw new Error('Child exited before startup');
        }),
      ]);
      const { port, event } = JSON.parse(line);
      assert.equal(event, 'Server running');
      const res = await fetch('http://127.0.0.1:' + port + '/api/auth/me', {
        headers: { Authorization: 'Bearer ' + buyer.token },
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).user.id, buyer.id.toString());
    } finally {
      child.kill('SIGTERM');
      const [status] = await closed;
      if (process.platform !== 'win32') assert.equal(status, 0);
    }
  }
});
