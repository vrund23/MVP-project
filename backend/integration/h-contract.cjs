const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, createHmac } = require('node:crypto');
const parser = require('@apidevtools/swagger-parser');
const { spec, compile, checkBody, checkResponse } = require('../quality/contract.cjs');
const fixture = require('../test-support/storeFixture');

test('OpenAPI resolves locally and rejects breaking changes to checkout and catalog responses', async () => {
  await parser.validate(structuredClone(spec), { resolve: { external: false } });
  for (const group of Object.values(spec.paths)) {
    for (const op of Object.values(group)) {
      for (const media of Object.values(op.requestBody?.content ?? {})) compile(media.schema);
      for (const response of Object.values(op.responses)) {
        for (const media of Object.values(response.content ?? {})) compile(media.schema);
      }
    }
  }
  for (const schema of Object.values(spec.components.schemas)) {
    // Compile every schema, even for endpoints that require a privileged owner.
    compile(schema);
  }
  assert.throws(() => checkBody(spec.paths['/orders'].post, { items: [] }), /request/);
  assert.throws(
    () => checkResponse(spec.paths['/products'].get, 200, { success: true, data: [] }),
    /response/,
  );
  assert.throws(() => checkResponse(spec.paths['/orders'].post, 202, {}), /unexpected HTTP/);
});

test('Express serves the documented methods and the real storefront client can complete checkout', async (t) => {
  const { base, owner, products, Order } = await fixture(t);
  const raw = globalThis.fetch;
  const routes = Object.keys(spec.paths);
  for (const route of routes) {
    const path = route.replace('{id}', products[1].id).replace('{publicId}', 'asset');
    const res = await raw(base + path, { method: 'OPTIONS' });
    assert.equal(res.status, 204, path);
    const methods = res.headers
      .get('allow')
      .split(', ')
      .filter((m) => !['HEAD', 'OPTIONS'].includes(m));
    const expected = Object.keys(spec.paths[route]).map((k) => k.toUpperCase());
    if (['/upload/single', '/upload/multiple'].includes(route)) expected.push('DELETE');
    assert.deepEqual(methods.sort(), expected.sort(), route);
  }
  for (const route of ['/products', '/products/{id}']) {
    const url = base + route.replace('{id}', products[1].id);
    const first = await raw(url);
    const etag = first.headers.get('etag');
    assert.ok(etag);
    checkResponse(spec.paths[route].get, first.status, await first.json());
    // Node fetch otherwise adds no-cache to conditional requests, forcing Express to return 200.
    const cached = await raw(url, {
      headers: { 'If-None-Match': etag, 'Cache-Control': 'max-age=0' },
    });
    assert.equal(cached.status, 304);
    checkResponse(spec.paths[route].get, cached.status, cached.body);
  }
  const { api } = await import('../../frontend/src/api.js');
  const storage = new Map();
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    value: { getItem: (k) => storage.get(k), setItem: (k, v) => storage.set(k, v) },
    configurable: true,
  });
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, 'localStorage', saved);
    else delete globalThis.localStorage;
  });
  let lastStatus;
  const checks = [];
  // Only replace the transport origin. Exercise the actual client serializer and Express handlers.
  async function send(url, options = {}) {
    const parsed = new URL(url);
    assert.equal(parsed.origin, 'http://localhost:5000');
    assert.ok(parsed.pathname.startsWith('/api/'));
    const path = parsed.pathname.slice(4);
    const route = path.replace(/\/[a-f0-9]{24}(?=\/|$)/gi, '/{id}');
    const operation = spec.paths[route]?.[(options.method || 'GET').toLowerCase()];
    assert.ok(operation, 'Undocumented request ' + route);
    checkBody(operation, options.body && JSON.parse(options.body));
    const res = await raw(base + path + parsed.search, { ...options, redirect: 'error' });
    lastStatus = res.status;
    assert.match(res.headers.get('content-type') || '', /application\/json/);
    checkResponse(operation, res.status, await res.clone().json());
    if (operation.security === undefined || path.startsWith('/auth/'))
      assert.match(res.headers.get('cache-control'), /no-store/);
    return res;
  }
  t.mock.method(globalThis, 'fetch', (...args) => {
    const request = send(...args);
    request.catch((error) => t.diagnostic(error.message));
    checks.push(request);
    return request;
  });
  // Client translates transport errors. Keep assertion details available to the test runner.
  t.after(() => Promise.all(checks));
  const credentials = { email: 'contract@example.test', password: randomUUID() };
  await api.register({ ...credentials, name: 'Contract' });
  assert.equal(lastStatus, 201);
  await api.login(credentials);
  assert.equal((await api.getMe()).user.role, 'customer');
  assert.equal((await api.getProducts({ page: 1, limit: 5 })).total, 51);
  await assert.rejects(api.getOwnerProducts(), { status: 403 });
  await assert.rejects(api.getProductById(products[0].id), { status: 404 });
  const product = (await api.getProductById(products[1].id)).data;
  const input = {
    items: [{ productId: product._id, variantId: product.variants[0].variantId, quantity: 1 }],
    paymentMethod: 'cod',
    expectedItemsPaise: Math.round(product.variants[0].price * 100),
    fulfillment: { method: 'pickup', timeSlot: 'morning_10_13', deliveryDate: '2099-06-15' },
    customizations: {
      cakeMessage: 'Happy birthday 🎂',
      greetingCardMessage: 'For you',
      dietaryNote: 'Eggless, nut allergy',
    },
  };
  const key = randomUUID();
  // A price change must not reserve stock or consume the checkout key.
  const stale = { ...input, expectedItemsPaise: input.expectedItemsPaise + 1 };
  const invalid = await raw(base + '/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + owner.token },
    body: JSON.stringify({ ...input, expectedItemsPaise: 'invalid' }),
  });
  assert.equal(invalid.status, 400);
  await assert.rejects(api.createOrder(stale, key), { status: 409 });
  assert.equal(await Order.countDocuments(), 0);
  const before = (await api.getProductById(product._id)).data;
  assert.equal(before.variants[0].stock, product.variants[0].stock);
  const order = (await api.createOrder(input, key)).data;
  assert.equal(lastStatus, 201);
  assert.deepEqual(order.customizations, input.customizations);
  assert.equal((await api.createOrder(stale, key)).data._id, order._id);
  assert.equal(lastStatus, 200);
  assert.equal((await api.getMyOrders()).data[0]._id, order._id);
  assert.equal((await api.getOrderById(order._id)).data.orderStatus, 'placed');
  assert.equal((await api.cancelOrder(order._id, 'Changed plans')).data.orderStatus, 'cancelled');
  const online = (await api.createOrder({ ...input, paymentMethod: 'card' }, randomUUID())).data;
  const gateway = (await api.createRazorpayOrder(online._id)).data;
  const payment = {
    id: 'pay_fixture',
    order_id: gateway.razorpayOrderId,
    amount: gateway.amount,
    currency: 'INR',
    status: 'captured',
    captured: true,
    amount_refunded: 0,
  };
  t.mock.method(require('../config/razorpay').payments, 'fetch', async () => payment);
  const proof = {
    internalOrderId: online._id,
    razorpay_order_id: payment.order_id,
    razorpay_payment_id: payment.id,
  };
  await assert.rejects(api.verifyPayment({ ...proof, razorpay_signature: '0'.repeat(64) }), { status: 400 });
  const signature = createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(payment.order_id + '|' + payment.id)
    .digest('hex');
  const verified = await api.verifyPayment({ ...proof, razorpay_signature: signature });
  assert.equal(verified.data.payment.status, 'paid');
  assert.equal(await Order.countDocuments(), 2);
  const headers = { Authorization: 'Bearer ' + owner.token };
  for (const path of [
    '/orders',
    '/products/owner/catalog',
    '/orders/customers',
    '/orders/jobs/summary',
    '/delivery/zones',
  ]) {
    const res = await send('http://localhost:5000/api' + path, { headers });
    assert.equal(res.status, 200, path);
  }
});
