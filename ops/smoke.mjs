import { setTimeout as wait } from 'node:timers/promises';

export const origins = Object.freeze({
  local: 'http://127.0.0.1:5000',
  staging: 'https://mchocolates-staging.onrender.com',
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
}

if (import.meta.main) await smoke(process.argv[2]);
