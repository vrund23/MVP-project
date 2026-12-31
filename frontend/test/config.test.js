import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import config, { validateApiUrl } from '../vite.config.js';
import { api } from '../src/api.js';

test('Vite rejects unsafe API settings without echoing their contents', () => {
  const check = (value, command = 'build') => validateApiUrl({ env: { VITE_API_URL: value }, command });
  for (const value of ['api', '//other.test/api', '/\\other.test', 'http:///api', 'https://',
    'ftp://other.test', 'https://user:private-marker@other.test', '/api?private-marker', '/api#fragment',
    'https://other.test:90000', 'http://remote.test/api', 'http://localhost.example.test/api']) {
    assert.throws(() => check(value), error =>
      error.message.includes('VITE_API_URL') && !error.message.includes('private-marker'));
  }
  check('http://dev.test/api', 'serve');
  check('http://127.0.0.1:5000/api');
});

test('API requests use local development defaults, same-origin builds or an explicit base URL', async t => {
  const previous = { NODE_ENV: process.env.NODE_ENV, VITE_API_URL: process.env.VITE_API_URL };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ success: true, data: [] }));
  await api.getProducts();
  assert.equal(fetch.mock.calls.at(-1).arguments[0], 'http://localhost:5000/api/products');

  process.env.NODE_ENV = 'production';
  const entry = fileURLToPath(new URL('../src/api.js', import.meta.url));
  for (const [value, expected] of [
    ['', '/api/products'], ['/shop/api/', '/shop/api/products'],
    [' https://backend.example.test/api/ ', 'https://backend.example.test/api/products'],
  ]) {
    process.env.VITE_API_URL = value;
    // Bundle only the API client, without reading local env files or writing to dist.
    const [bundle] = await build({
      ...config, envDir: false, configFile: false, publicDir: false, logLevel: 'silent',
      build: { write: false, lib: { entry, formats: ['es'] } },
    });
    const code = Buffer.from(bundle.output[0].code).toString('base64');
    const client = await import('data:text/javascript;base64,' + code);
    await client.api.getProducts();
    assert.equal(fetch.mock.calls.at(-1).arguments[0], expected);
  }
});

test('public build rejects accidental secrets and storefront headers protect checkout', async () => {
  assert.throws(() => validateApiUrl({ env: { VITE_JWT_SECRET: 'private-marker' }, command: 'build' }),
    error => error.message.includes('VITE_API_URL') && !error.message.includes('private-marker'));
  const { readFile } = await import('node:fs/promises');
  const config = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
  const headers = Object.fromEntries(config.headers[0].headers.map(({ key, value }) => [key, value]));
  assert.equal(headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(headers['X-Frame-Options'], 'DENY');
  const policy = headers['Content-Security-Policy'];
  assert.match(policy, /frame-ancestors 'none'/);
  assert.match(policy, /https:\/\/checkout\.razorpay\.com/);
  assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval/);
});

test('Vercel metadata stays out of the client while the configured API and session proxy work', async t => {
  const settings = {
    VERCEL: '1', VITE_VERCEL_ENV: 'production', VITE_VERCEL_URL: 'metadata-marker',
    VIT_API_URL: 'typo-marker', VITE_API_URL: 'https://mvp-project-814z.onrender.com/api',
    VITE_JWT_SECRET: 'secret-marker', MFA_ENCRYPTION_KEY: 'backend-marker',
  };
  for (const [name, value] of Object.entries(settings)) {
    const original = process.env[name];
    t.after(() => {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    });
    process.env[name] = value;
  }
  const entry = fileURLToPath(new URL('../src/api.js', import.meta.url));
  const compile = () => build({
    ...config, envDir: false, configFile: false, publicDir: false, logLevel: 'silent',
    build: { write: false, lib: { entry, formats: ['es'] } },
  });
  const [bundle] = await compile();
  const code = bundle.output[0].code;
  assert.doesNotMatch(code, /metadata-marker|secret-marker|backend-marker|typo-marker/);
  const client = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ success: true, data: [] }));
  await client.api.getProducts();
  assert.equal(fetch.mock.calls.at(-1).arguments[0], settings.VITE_API_URL + '/products');
  await client.api.login({});
  assert.equal(fetch.mock.calls.at(-1).arguments[0], '/session-api/login');
  delete process.env.VITE_API_URL;
  await assert.rejects(compile(), /Use VITE_API_URL/);
  assert.throws(() => validateApiUrl({ env: { VITE_API_URL_SECRET: 'private-marker' }, command: 'build' }),
    /Only VITE_API_URL/);
});
