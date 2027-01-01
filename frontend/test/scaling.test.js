import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { imageSources } from '../src/productImages.js';
import { api } from '../src/api.js';

test('responsive catalog images preserve unknown, signed and transformed URLs', () => {
  const base = 'https://res.cloudinary.com/store/image/upload/';
  const src = base + 'v9876/bakery_catalog/cake.webp';
  const card = imageSources(src);
  assert.match(card.srcSet, /c_limit,w_320,f_auto,q_auto\/v9876\/bakery_catalog\/cake.webp 320w/);
  assert.match(card.srcSet, /1000w$/);
  assert.match(imageSources(src, true).src, /w_128/);
  const seed = 'https://images.unsplash.com/photo-123-ab?fit=crop&w=800';
  assert.match(imageSources(seed).src, /fit=crop&w=640&auto=format/);
  for (const url of [src + '?token=example', base + 's--sample--/v123/a.jpg',
    base + 'c_fill/v123/a.jpg', 'https://res.cloudinary.com.example/test', seed + '&s=signed']) {
    assert.deepEqual(imageSources(url), { src: url });
  }
});

test('immutable caching applies only to fingerprinted build assets', async () => {
  const config = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url)));
  const rule = config.headers.find(entry => entry.headers.some(h => h.value.includes('immutable')));
  const pattern = new RegExp('^' + rule.source.replace(':file', '') + '$');
  for (const asset of ['/assets/index-a_bc2D-E.js', '/assets/index-BwwHbg_b.css']) assert.match(asset, pattern);
  for (const url of ['/', '/index.html', '/assets/plain.js', '/session-api/login', '/api/orders']) {
    assert.doesNotMatch(url, pattern);
  }
});

test('page changes and literal searches are sent to the intended catalog and report routes', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push([new URL(url), options]);
    return Response.json({ success: true, data: [], pages: 0 });
  });
  const params = { page: 2, limit: 12, search: 'Cake & [A]' };
  await api.getProducts(params);
  await api.getOwnerProducts(params);
  await api.getAllOrders({ ...params, status: 'placed', summary: 'counts' });
  await api.getCustomers({ page: 2 });
  assert.deepEqual(requests.map(([url]) => url.pathname), [
    '/api/products', '/api/products/owner/catalog', '/api/orders', '/api/orders/customers',
  ]);
  assert.equal(requests[0][1].cache, 'no-cache');
  assert.equal(requests[1][1].cache, 'no-store');
  for (const [url] of requests.slice(0, 3)) assert.equal(url.searchParams.get('search'), params.search);
  for (const [url] of requests) assert.equal(url.searchParams.get('page'), '2');
});
