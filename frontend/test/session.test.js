import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api } from '../src/api.js';

test('credentials stay in memory, concurrent requests refresh once and sign-out sends CSRF proof', async t => {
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
