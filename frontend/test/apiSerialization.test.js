import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api } from '../src/api.js';

test('JSON requests and responses preserve Unicode, booleans and zero values', async (t) => {
  const input = { name: 'Zoë 🎂', phone: '00123' };
  const result = { success: true, data: { stock: 0, isAvailable: false, ...input } };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(options.body), input);
    return Response.json(result);
  });
  assert.deepEqual(await api.register(input), result);
});

test('JSON errors preserve a safe user message and HTTP status', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(
    JSON.stringify({ success: false, message: 'Invalid request.' }),
    { status: 400, headers: { 'Content-Type': 'application/problem+json; charset=utf-8' } }
  ));
  await assert.rejects(api.getProducts(), { message: 'Invalid request.', status: 400 });
});

test('empty, non-object, malformed and HTML responses never expose raw content', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch');
  for (const [status, type, body] of [
    [502, 'text/html', '<h1>private-marker</h1>'],
    [500, 'application/json', '{"message":"private-marker"'],
    [503, 'application/json', '{"message":"private-marker","stack":"upstream"}'],
    [200, 'application/json', ''],
    [200, 'application/json', 'null'],
    [200, 'application/json', '[]'],
  ]) {
    fetch.mock.mockImplementation(async () =>
      new Response(body, { status, headers: { 'Content-Type': type } }));
    await assert.rejects(api.getProducts(), {
      message: `Unexpected server response (HTTP ${status}).`, status,
    });
  }
  fetch.mock.mockImplementation(async () => new Response(null, { status: 204 }));
  assert.equal(await api.getProducts(), null);
});

test('valid request references are attached to errors and shown only on server failures', async t => {
  const id = '5a04671a-92b7-4074-a49c-ca0a7f29ab9a';
  const fetch = t.mock.method(globalThis, 'fetch');
  for (const [status, reference] of [[500, id], [400, id], [503, 'private-marker']]) {
    fetch.mock.mockImplementation(async () => Response.json({ success: false, message: 'Failed.' }, {
      status, headers: { 'X-Request-ID': reference },
    }));
    await assert.rejects(api.getProducts(), error => {
      assert.equal(error.requestId, reference === id ? id : undefined);
      assert.equal(error.message, status === 500 ? 'Failed. Reference ' + id : 'Failed.');
      return true;
    });
  }
});

test('the storefront uses resource updates, separate cancellation and scoped history pages', async t => {
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: { getItem: () => 'session', setItem() {} },
  });
  t.after(() => {
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
    else delete globalThis.localStorage;
  });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { pathname, search } = new URL(url);
    if (pathname.endsWith('/auth/login')) return Response.json({ success: true, token: 'fixture',
      user: { id: 'id' }, sessionId: 'session', expiresIn: 900 });
    assert.equal(options.headers.Authorization, 'Bearer fixture');
    if (options.body) assert.equal(options.headers['Content-Type'], 'application/json');
    requests.push([options.method || 'GET', pathname + search, options.body && JSON.parse(options.body)]);
    const data = !options.method ? [] : {
      _id: 'o', items: [], orderStatus: pathname.endsWith('/cancellation') ? 'cancelled' : 'confirmed',
    };
    return Response.json({ success: true, data });
  });
  await api.login({});
  await api.updateProduct('p', { isAvailable: false });
  await api.updateOrderStatus('o', 'confirmed');
  await api.cancelOrder('o', 'Changed plans');
  await api.getMyOrders({ page: 2, limit: 20, customer: 'other' });
  await api.getMyOrders();
  assert.deepEqual(requests, [
    ['PATCH', '/api/products/p', { isAvailable: false }],
    ['PATCH', '/api/orders/o', { orderStatus: 'confirmed' }],
    ['PUT', '/api/orders/o/cancellation', { reason: 'Changed plans' }],
    ['GET', '/api/orders/my-orders?page=2&limit=20', undefined],
    ['GET', '/api/orders/my-orders', undefined],
  ]);
});

test('network failures show safe messages without replaying changes or clearing a session', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('private-network-marker'); });
  await assert.rejects(api.getProducts(), error => {
    assert.match(error.message, /reach the server/i);
    assert.doesNotMatch(error.message, /private-network-marker/);
    assert.equal(error.status, undefined);
    return true;
  });
  await assert.rejects(api.login({}), /connection/i);
  assert.equal(fetch.mock.callCount(), 2);
});

test('failed and malformed replies cannot confirm an order change or be treated as empty history', async t => {
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: { getItem: () => 'session', setItem() {} },
  });
  t.after(() => {
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
    else delete globalThis.localStorage;
  });
  const order = { _id: 'one', items: [], orderStatus: 'confirmed' };
  const ref = '5a04671a-92b7-4074-a49c-ca0a7f29ab9a';
  const fetch = t.mock.method(globalThis, 'fetch');
  for (const body of [
    { success: false, message: 'private-marker' },
    { success: true },
    { success: true, data: { ...order, _id: 'another' } },
    { success: true, data: { ...order, orderStatus: 'placed' } },
    { success: true, data: { ...order, items: [null] } },
  ]) {
    fetch.mock.mockImplementation(async () => Response.json(body, { headers: { 'X-Request-ID': ref } }));
    await assert.rejects(api.updateOrderStatus('one', 'confirmed'), error => {
      assert.doesNotMatch(error.message, /private-marker/);
      assert.equal(error.requestId, ref);
      return true;
    });
    await assert.rejects(api.cancelOrder('one', 'reason'));
    await assert.rejects(api.getAllOrders());
  }
  fetch.mock.mockImplementation(async () => new Response(null, { status: 204 }));
  await assert.rejects(api.cancelOrder('one'), /refresh/i);
  fetch.mock.mockImplementation(async () => Response.json({ success: true, data: [null] }));
  await assert.rejects(api.getMyOrders());
  fetch.mock.mockImplementation(async () => Response.json({ success: true, data: order }));
  assert.deepEqual((await api.updateOrderStatus('one', 'confirmed')).data, order);
  await assert.rejects(api.updateOrderStatus('one', 'confirmed', 'paid'));
  fetch.mock.mockImplementation(async () => Response.json({ success: false, message: 'private-marker' }));
  await assert.rejects(api.getProducts(), /unexpected server response/i);
  await assert.rejects(api.createOrder({}, 'checkout-key-1234'), /check my orders/i);
});
