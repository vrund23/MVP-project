import { setTimeout as wait } from 'node:timers/promises';
import { stagingApi, stagingHost } from '../frontend/src/storefront.js';

export const origins = Object.freeze({
  local: 'http://127.0.0.1:5000',
  staging: new URL(stagingApi).origin,
  production: 'https://mvp-project-814z.onrender.com',
});

const checks = [
  ['/api/health', body => body.status === 'healthy'],
  ['/api/ready', body => body.success === true && body.status === 'ready'],
  ['/api/products?page=1&limit=1', body =>
    body.success === true && body.page === 1 && body.limit === 1 &&
    Array.isArray(body.data) && body.count === body.data.length && body.count <= 1 &&
    Number.isInteger(body.total) && body.total >= body.count &&
    body.data.every(product => product.isAvailable === true)],
];

export async function smoke(target, request = fetch, sleep = wait) {
  if (!Object.hasOwn(origins, target)) throw new Error('Choose local, staging or production');
  for (const [path, valid] of checks) {
    for (let attempt = 0; ; attempt++) {
      const response = await request(origins[target] + path, {
        signal: AbortSignal.timeout(12000), redirect: 'error', cache: 'no-store',
      }).catch(() => null);
      if (response?.status === 200) {
        const body = await response.json().catch(() => null);
        if (!body || !valid(body)) throw new Error('Unexpected response from ' + path);
        console.log('Passed GET ' + path);
        break;
      }
      await response?.body?.cancel();
      if (attempt === 4 || (response && ![502, 503, 504].includes(response.status))) {
        throw new Error('GET ' + path + ' failed with ' + (response?.status ?? 'network error'));
      }
      await sleep(2000 * (2 ** attempt));
    }
  }
  if (target === 'staging') {
    // Passing readiness alone doesn't prove a browser can submit checkout.
    // Preflight only. Never send a token, order or payment.
    const origin = 'https://' + stagingHost;
    const required = ['authorization', 'content-type', 'idempotency-key'];
    const response = await request(stagingApi + '/orders', {
      method: 'OPTIONS', redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(12000),
      headers: { Origin: origin, 'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': required.join(', ') },
    });
    const allowed = header => (response.headers.get(header) || '').toLowerCase().split(/,\s*/);
    if (response.status !== 204 || response.headers.get('access-control-allow-origin') !== origin ||
        !allowed('access-control-allow-methods').includes('post') ||
        !required.every(name => allowed('access-control-allow-headers').includes(name))) {
      throw new Error('Staging checkout preflight failed. Check FRONTEND_URL and the staging origin.');
    }
    console.log('Passed OPTIONS /api/orders for the staging storefront');
  }
}

if (import.meta.main) await smoke(process.argv[2]);
