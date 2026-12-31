const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const express = require('express');
const { mockAccounts } = require('../test-support/accounts');
const orders = require('../controllers/orderController');
const { apiLimiter } = require('../middleware/rateLimiter');

test('only order creation consumes the checkout limit on the order router', async (t) => {
  // Exercise the real JWT, role and rate-limit middleware without writing orders.
  for (const name of Object.keys(orders)) {
    t.mock.method(orders, name, (req, res) => res.sendStatus(204));
  }
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  t.after(() => {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  });
  const { owner, customer } = mockAccounts(t.mock);
  const app = express();
  app.use('/api', apiLimiter);
  app.use('/api/orders', require('../routes/orderRoutes'));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/orders`;
  async function request(method, path, token) {
    const hasBody = method === 'POST' || method === 'PUT';
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    if (hasBody) headers['Content-Type'] = 'application/json';
    const response = await fetch(base + path, {
      method,
      headers,
      body: hasBody ? '{}' : undefined,
    });
    await response.text();
    return response.status;
  }

  assert.equal(await request('POST', ''), 401);
  assert.equal(await request('PUT', '/123/cancel'), 401);
  assert.equal(await request('PUT', '/123/status', customer), 403);
  assert.equal(await request('GET', '', owner), 204);
  assert.equal(await request('GET', '/my-orders', customer), 204);
  assert.equal(await request('PUT', '/123/cancel', customer), 204);

  for (let attempt = 1; attempt <= 15; attempt++) {
    assert.equal(await request('POST', '', customer), 204, `checkout attempt ${attempt}`);
  }
  assert.equal(await request('POST', '', customer), 429);

  // Owner and customer share an IP with the throttled checkout client.
  assert.equal(await request('PUT', '/123/status', owner), 204);
  assert.equal(await request('GET', '', owner), 204);
  assert.equal(await request('GET', '/123', customer), 204);
  assert.equal(await request('GET', '/my-orders', customer), 204);
  assert.equal(await request('PUT', '/123/cancel', owner), 204);
  assert.equal(await request('PUT', '/123/status', customer), 403);
});
