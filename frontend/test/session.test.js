import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, sessionState } from '../src/api.js';

function browser(t) {
  const saved = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: k => saved.get(k), setItem: (k,v) => saved.set(k,v), removeItem: k => saved.delete(k),
  } });
  globalThis.window = new EventTarget();
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
    delete globalThis.window;
  });
  return saved;
}

test('credentials stay in memory, concurrent requests refresh once and sign-out sends CSRF proof', async t => {
  const saved = browser(t);
  const actions = [];
  const session = { success: true, sessionId: 'ref', expiresIn: 900, user: { id: 'abc' } };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const action = url.split('/').at(-1);
    actions.push(action);
    if (action === 'me') {
      assert.equal(options.headers.Authorization, 'Bearer renewed');
      return Response.json({ success: true, user: session.user });
    }
    assert.equal(options.credentials, 'include');
    if (action === 'login') return Response.json({ ...session, token: 'first', expiresIn: 1 });
    if (action === 'csrf') return Response.json({ success: true, csrf: 'proof' });
    assert.equal(options.headers['X-CSRF-Token'], 'proof');
    if (action === 'refresh') return Response.json({ ...session, token: 'renewed' });
    assert.equal(options.headers.Authorization, 'Bearer renewed');
    return new Response(null, { status: 204 });
  });
  await api.login({});
  await Promise.all([api.getMe(), api.getMe()]);
  assert.deepEqual([...saved], [['m_session', 'ref']]);
  await api.logout(true);
  assert.equal(saved.size, 0);
  assert.deepEqual(actions, ['login','csrf','refresh','me','me','csrf','logout-all']);
});

test('sign-out hides the session before the network responds and a late refresh cannot restore it', async t => {
  const saved = browser(t);
  const refreshing = Promise.withResolvers();
  const refreshed = Promise.withResolvers();
  const revoked = Promise.withResolvers();
  const session = { success: true, sessionId: 'ref', token: 'secret', user: { id: 'abc' }, expiresIn: 900 };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/login')) return Response.json(session);
    if (url.endsWith('/csrf')) return Response.json({ success: true, csrf: 'proof' });
    if (url.endsWith('/refresh')) {
      refreshing.resolve();
      return refreshed.promise;
    }
    assert.ok(url.endsWith('/logout'));
    assert.equal(options.headers['X-CSRF-Token'], 'proof');
    assert.equal(options.keepalive, true);
    return revoked.promise;
  });
  await api.login({});
  const restoring = api.restore();
  await refreshing.promise;
  let hidden = false;
  window.addEventListener('session-expired', () => { hidden = true; });
  const signingOut = api.logout();
  assert.ok(hidden);
  assert.equal(sessionState().ending, 'logout');
  await assert.rejects(api.restore(), /sign in again/);
  refreshed.resolve(Response.json(session));
  await assert.rejects(restoring, /Session changed/);
  assert.equal(sessionState().ending, 'logout');
  revoked.resolve(new Response(null, { status: 204 }));
  await signingOut;
  assert.equal(saved.size, 0);
});

test('failed sign-out everywhere stays signed out across reload and retries with the same scope', async t => {
  const saved = browser(t);
  const session = { success: true, sessionId: 'ref', user: { id: 'abc' }, expiresIn: 900 };
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/login')) return Response.json({ ...session, token: 'first' });
    if (url.endsWith('/csrf')) return Response.json({ success: true, csrf: 'proof' });
    if (url.endsWith('/refresh')) return Response.json({ ...session, token: 'renewed' });
    assert.ok(url.endsWith('/logout-all'));
    assert.equal(sessionState().ending, 'logout-all');
    assert.equal(options.headers.Authorization, attempts++ ? 'Bearer renewed' : 'Bearer first');
    if (attempts === 1) return new Response(null, { status: 503 });
    return new Response(null, { status: 204 });
  });
  await api.login({});
  await assert.rejects(api.logout(true), { status: 503 });
  const reloaded = await import('../src/api.js?reload');
  assert.equal(reloaded.sessionState().ending, 'logout-all');
  await assert.rejects(reloaded.api.restore(), /sign in again/);
  await reloaded.api.logout(true);
  assert.equal(attempts, 2);
  assert.equal(saved.size, 0);
});
