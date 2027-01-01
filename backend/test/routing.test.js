const { test, before, after, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { mockAccounts } = require('../test-support/accounts');
const { apiLimiter, authLimiter, checkoutLimiter } = require('../middleware/rateLimiter');

const previousSecret = process.env.JWT_SECRET;
const tokens = {};
let server, base;

before(async () => {
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  Object.assign(tokens, mockAccounts(mock));
  // Identify the selected handler while keeping auth, uploads and limiters real.
  for (const name of ['auth', 'order', 'payment', 'product', 'upload']) {
    const controller = require(`../controllers/${name}Controller`);
    for (const action of Object.keys(controller)) {
      mock.method(controller, action, (req, res) => res.json({ action, params: req.params }));
    }
  }
  server = require('../app').listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}/api`;
});

beforeEach(async () => {
  for (const limiter of [apiLimiter, authLimiter, checkoutLimiter]) {
    await limiter.resetKey('127.0.0.1');
  }
});

after(() => {
  server?.close();
  mock.restoreAll();
  if (previousSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousSecret;
});

async function request(method, path, role, status = 200) {
  const headers = role ? { Authorization: `Bearer ${tokens[role]}` } : {};
  let body;
  if (method === 'POST' && path.startsWith('/upload/')) {
    body = new FormData();
    const field = path === '/upload/single' ? 'image' : 'images';
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVQI12P4//8/AAX+Av7czFnnAAAAAElFTkSuQmCC', 'base64');
    body.append(field, new Blob([png], { type: 'image/png' }), 'fixture.png');
  } else if (['POST', 'PUT', 'PATCH'].includes(method)) {
    headers['Content-Type'] = 'application/json';
    body = '{}';
  }
  const res = await fetch(base + path, { method, body, headers, redirect: 'error' });
  const result = await res.json();
  assert.equal(res.status, status, `${method} ${path} as ${role || 'guest'}`);
  return result;
}

test('each business route selects its intended controller and enforces its role', async () => {
  const id = '0123456789abcdef01234567';
  const routes = [
    ['POST', '/auth/register', 'register'],
    ['POST', '/auth/login', 'login'],
    ['GET', '/auth/me', 'getMe', 'customer'],
    ['GET', '/products?category=cakes', 'getProducts'],
    ['GET', `/products/${id}`, 'getProductById'],
    ['GET', '/products/owner/catalog', 'getOwnerProducts', 'owner'],
    ['GET', `/products/owner/catalog/${id}`, 'getOwnerProductById', 'owner'],
    ['POST', '/products', 'createProduct', 'owner'],
    ['PATCH', `/products/${id}`, 'updateProduct', 'owner'],
    ['PUT', `/products/${id}`, 'updateProduct', 'owner'],
    ['DELETE', `/products/${id}`, 'deleteProduct', 'owner'],
    ['POST', '/orders', 'createOrder', 'customer'],
    ['GET', '/orders/my-orders?page=1', 'getMyOrders', 'customer'],
    ['GET', `/orders/${id}`, 'getOrderById', 'customer'],
    ['GET', '/orders', 'getAllOrders', 'owner'],
    ['GET', '/orders/customers', 'getCustomers', 'owner'],
    ['GET', '/orders/performance', 'performanceReport', 'owner'],
    ['GET', '/orders/jobs/summary', 'jobSummary', 'owner'],
    ['PATCH', `/orders/${id}`, 'updateOrderStatus', 'owner'],
    ['PUT', `/orders/${id}/cancellation`, 'cancelOrder', 'customer'],
    ['PUT', `/orders/${id}/status`, 'updateOrderStatus', 'owner'],
    ['PUT', `/orders/${id}/cancel`, 'cancelOrder', 'customer'],
    ['POST', '/payments/create-order', 'createRazorpayOrder', 'customer'],
    ['POST', '/payments/verify', 'verifyPayment', 'customer'],
    ['POST', '/upload/single', 'uploadSingleImage', 'owner'],
    ['POST', '/upload/multiple', 'uploadMultipleImages', 'owner'],
    ['DELETE', '/upload/bakery_catalog%2Ftest', 'deleteImage', 'owner'],
  ];
  await request('PUT', '/products/owner/catalog', 'owner', 405);
  await request('PATCH', '/orders/my-orders', 'owner', 405);
  for (const [method, path, action, role] of routes) {
    const result = await request(method, path, role);
    assert.equal(result.action, action, path);
    if (path.includes(id)) assert.equal(result.params.id, id);
    if (action === 'deleteImage') assert.equal(result.params.publicId, 'bakery_catalog/test');
    if (role) await request(method, path, null, 401);
    if (role === 'owner') await request(method, path, 'customer', 403);
  }
});

test('only login and registration POSTs consume the shared authentication quota', async () => {
  await request('GET', '/auth/me', 'customer');
  await request('GET', '/auth/login', null, 405);
  await request('POST', '/auth/missing', null, 404);
  for (let i = 0; i < 50; i++) {
    await request('POST', i % 2 ? '/auth/register' : '/auth/login');
  }
  await request('POST', '/auth/login', null, 429);
  await request('POST', '/auth/register', null, 429);
  await request('GET', '/auth/me', 'customer');
});

test('only authenticated checkout and payment POSTs consume the checkout quota', async () => {
  await request('POST', '/payments/verify', null, 401);
  await request('GET', '/payments/create-order', 'customer', 405);
  await request('POST', '/payments/missing', 'customer', 404);
  const paths = ['/orders', '/payments/create-order', '/payments/verify'];
  for (let i = 0; i < 15; i++) await request('POST', paths[i % paths.length], 'customer');
  for (const path of paths) await request('POST', path, 'customer', 429);
  await request('POST', '/payments/verify', null, 401);
  await request('GET', '/orders', 'owner');
});
