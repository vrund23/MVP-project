import test from 'node:test';
import assert from 'node:assert/strict';
import { release } from './release.mjs';
import { origins, smoke } from './smoke.mjs';

const sha = 'a'.repeat(40);
const old = 'b'.repeat(40);
const env = {
  GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: 'example/store', GITHUB_SHA: sha,
  MAIN_SHA: sha, APPROVED_SHA: sha, RENDER_API_KEY: 'mock', STAGING_ID: 'srv-test', PRODUCTION_ID: 'srv-prod',
};
const instant = async () => {};

function harness(opts = {}) {
  const posts = [];
  const probes = [];
  const api = async (path, commit) => {
    const [id, route, deployId] = path.split('/');
    const stage = id === env.STAGING_ID ? 'staging' : 'production';
    if (!route) return {
      id, repo: 'https://github.com/example/store', branch: 'main', rootDir: 'backend',
      autoDeployTrigger: 'off', serviceDetails: { url: origins[stage], healthCheckPath: '/api/ready' },
      ...opts.service,
    };
    if (commit) {
      posts.push({ path, commit });
      if (opts.disconnect) throw new Error('timeout');
      return { id: 'dep-next' };
    }
    if (deployId) return { id: deployId, status: opts.status ?? 'live' };
    assert.equal(route, 'deploys?status=live&limit=2');
    const started = posts.some(p => p.path === id + '/deploys');
    const current = started ? opts.after ?? sha : opts[stage] ?? old;
    return [{ deploy: { status: 'live', id: started ? 'dep-next' : 'dep-old', commit: { id: current } } }];
  };
  const probe = async name => {
    probes.push(name);
    if (opts.fail === name) throw new Error('unhealthy');
  };
  const run = (name, overrides) => release(name, { ...env, ...overrides }, api, probe, instant);
  return { posts, probes, run };
}

test('staging posts exactly the tested commit and checks it after becoming live', async () => {
  const h = harness();
  await h.run('staging');
  assert.deepEqual(h.posts, [{ path: 'srv-test/deploys', commit: sha }]);
  assert.deepEqual(h.probes, ['staging']);
});

test('production checks staging again before releasing the same revision', async () => {
  const h = harness({ staging: sha });
  await h.run('production');
  assert.deepEqual(h.posts, [{ path: 'srv-prod/deploys', commit: sha }]);
  assert.deepEqual(h.probes, ['staging', 'production']);
});

test('rerunning an already live revision only probes the service', async () => {
  const h = harness({ staging: sha });
  await h.run('staging');
  assert.equal(h.posts.length, 0);
  assert.deepEqual(h.probes, ['staging']);
});

test('stale, unapproved, mismatched or unhealthy staging blocks production', async () => {
  for (const [opts, overrides] of [
    [{}, {}], [{ staging: sha, fail: 'staging' }, {}],
    [{ staging: sha }, { APPROVED_SHA: '' }], [{ staging: sha }, { MAIN_SHA: old }],
    [{ staging: sha }, { GITHUB_REF: 'refs/heads/dev' }], [{ staging: sha }, { PRODUCTION_ID: env.STAGING_ID }],
    [{ staging: sha, service: { autoDeployTrigger: 'commit' } }, {}],
    [{ staging: sha, service: { serviceDetails: { url: origins.production } } }, {}],
  ]) {
    const h = harness(opts);
    await assert.rejects(h.run('production', overrides));
    assert.equal(h.posts.length, 0);
  }
});

test('ambiguous, failed, stalled or replaced deployments stop without replaying POST', async () => {
  for (const opts of [{ disconnect: true }, { status: 'build_failed' }, { status: 'queued' }, { after: old }]) {
    const h = harness(opts);
    await assert.rejects(h.run('staging'));
    assert.equal(h.posts.length, 1);
    assert.equal(h.probes.length, 0);
  }
});

test('smoke tolerates a temporary 503 and checks only public GET routes', async () => {
  const calls = [];
  const answers = [
    new Response(null, { status: 503 }), Response.json({ status: 'healthy' }),
    Response.json({ status: 'ready', success: true }),
    Response.json({ success: true, count: 1, total: 18, page: 1, limit: 1, data: [{ isAvailable: true }] }),
  ];
  await smoke('local', async (url, options) => {
    assert.equal(options.method ?? 'GET', 'GET');
    assert.equal(options.redirect, 'error');
    calls.push(new URL(url).pathname);
    return answers.shift();
  }, instant);
  assert.deepEqual(calls, ['/api/health', '/api/health', '/api/ready', '/api/products']);
});

test('smoke rejects redirects, invalid JSON, hidden items and persistent outages', async () => {
  for (const response of [new Response(null, { status: 302 }), new Response('html'),
    Response.json({ success: true, count: 1, total: 1, page: 1, limit: 1, data: [{ isAvailable: false }] })]) {
    const answers = [Response.json({ status: 'healthy' }), Response.json({ success: true, status: 'ready' }), response];
    await assert.rejects(smoke('local', async () => answers.shift(), instant), /products/);
  }
  await assert.rejects(smoke('local', async () => new Response(null, { status: 503 }), instant), /503/);
});
