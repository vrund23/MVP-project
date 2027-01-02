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
const hook = id => 'https://api.render.com/deploy/' + id + '?key=mock';
const instant = async () => {};

function harness(opts = {}) {
  const posts = [];
  const probes = [];
  const request = async (url, options) => {
    assert.equal(options.redirect, 'error');
    if (options.method === 'POST') {
      posts.push({ url, headers: options.headers, body: options.body });
      if (opts.disconnect) throw new Error('timeout ' + url);
      return Response.json(opts.payload ?? { deploy: { id: 'dep-next' } }, { status: opts.http ?? 200 });
    }
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization, 'Bearer mock');
    const prefix = 'https://api.render.com/v1/services/';
    assert.ok(url.startsWith(prefix) && !url.includes('key='));
    if (opts.denied) return new Response(null, { status: 403 });
    const [id, route, deployId] = url.slice(prefix.length).split('/');
    const stage = id === env.STAGING_ID ? 'staging' : 'production';
    if (!route) return Response.json({
      id, repo: 'https://github.com/example/store', branch: 'main', rootDir: 'backend',
      autoDeployTrigger: 'off', serviceDetails: { url: origins[stage], healthCheckPath: '/api/ready' },
      ...opts.service,
    });
    if (deployId) return Response.json({ id: deployId, status: opts.status ?? 'live' });
    assert.equal(route, 'deploys?status=live&limit=2');
    const started = posts.some(p => new URL(p.url).pathname === '/deploy/' + id);
    const current = started ? opts.after ?? sha : opts[stage] ?? old;
    return Response.json([{ deploy: { status: 'live', id: started ? 'dep-next' : 'dep-old', commit: { id: current } } }]);
  };
  const probe = async name => {
    probes.push(name);
    if (opts.fail === name) throw new Error('unhealthy');
  };
  const run = (name, overrides) => release(name, {
    ...env, RENDER_DEPLOY_HOOK_URL: hook(name === 'production' ? env.PRODUCTION_ID : env.STAGING_ID), ...overrides,
  }, request, probe, instant);
  return { posts, probes, run };
}

test('staging posts exactly the tested commit and checks it after becoming live', async () => {
  const h = harness();
  await h.run('staging');
  assert.deepEqual(h.posts, [{ url: hook('srv-test') + '&ref=' + sha, headers: undefined, body: undefined }]);
  assert.deepEqual(h.probes, ['staging']);
});

test('production checks staging again before releasing the same revision', async () => {
  const h = harness({ staging: sha });
  await h.run('production');
  assert.deepEqual(h.posts, [{ url: hook('srv-prod') + '&ref=' + sha, headers: undefined, body: undefined }]);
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

test('missing, malformed, redirected or cross-service hooks fail before a POST', async () => {
  const valid = hook(env.STAGING_ID);
  for (const value of [undefined, '', hook(env.PRODUCTION_ID), valid.replace('https:', 'http:'),
    valid.replace('render.com', 'render.com.invalid'), valid.replace('mock', ''), valid + '&ref=' + old,
    valid + '#fragment', valid + '&key=second', valid.replace('api.', 'user@api.')]) {
    const h = harness();
    await assert.rejects(h.run('staging', { RENDER_DEPLOY_HOOK_URL: value }), /RENDER_DEPLOY_HOOK_URL/);
    assert.equal(h.posts.length, 0);
  }
  const h = harness({ staging: sha });
  await assert.rejects(h.run('production', { RENDER_DEPLOY_HOOK_URL: valid }), /RENDER_DEPLOY_HOOK_URL/);
  assert.equal(h.posts.length, 0);
});

test('read-only access must work before any deploy', async () => {
  const h = harness({ denied: true });
  await assert.rejects(h.run('staging'), /403/);
  assert.equal(h.posts.length, 0);
});

test('queued, redirected, malformed and failed hooks never retry, leak the URL or pass smoke', async () => {
  for (const options of [{ http: 202 }, { http: 307 }, { http: 404 }, { payload: { id: 'dep-wrong' } },
    { payload: { deploy: { id: '../bad' } } }, { disconnect: true }]) {
    const h = harness(options);
    await assert.rejects(h.run('staging'), error => !/key=|mock|api\.render\.com/.test(error.stack));
    assert.equal(h.posts.length, 1);
    assert.deepEqual(h.probes, []);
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

test('staging checks the exact browser origin and checkout headers without placing an order', async () => {
  const origin = 'https://mvp-project-git-staging-vrund23s-projects.vercel.app';
  const check = (allowed, headers) => smoke('staging', async (url, options) => {
    if (url.endsWith('/health')) return Response.json({ status: 'healthy' });
    if (url.endsWith('/ready')) return Response.json({ status: 'ready', success: true });
    if (url.includes('/products?')) return Response.json({
      success: true, count: 0, total: 0, page: 1, limit: 1, data: [],
    });
    assert.equal(url, 'https://mchocolates-staging.onrender.com/api/orders');
    assert.equal(options.method, 'OPTIONS');
    assert.equal(options.body, undefined);
    assert.equal(options.headers.Origin, origin);
    assert.equal(options.headers['Access-Control-Request-Method'], 'POST');
    assert.equal(options.headers.Authorization, undefined);
    return new Response(null, { status: 204, headers: {
      'Access-Control-Allow-Origin': allowed, 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': headers,
    } });
  }, instant);
  const required = 'Authorization, Content-Type, Idempotency-Key';
  await check(origin, required);
  await assert.rejects(check('*', required), /preflight/);
  await assert.rejects(check(origin, 'Authorization, Content-Type'), /preflight/);
});
