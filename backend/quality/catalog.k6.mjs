import http from 'k6/http';
import { check } from 'k6';

// No remote target, credentials or writes. The parent starts a seeded loopback server.
if (!/^[1-9]\d{0,4}$/.test(__ENV.PORT) || Number(__ENV.PORT) > 65535) throw new Error('Invalid test port');
const origin = 'http://127.0.0.1:' + __ENV.PORT;

export const options = {
  maxRedirects: 0,
  scenarios: {
    browse: { executor: 'per-vu-iterations', vus: 2, iterations: 6, maxDuration: '10s' },
    rush: { executor: 'per-vu-iterations', vus: 12, iterations: 5, startTime: '2s', maxDuration: '20s' },
  },
  thresholds: {
    checks: ['rate==1'],
    http_req_failed: ['rate==0'],
    'http_req_duration{scenario:rush}': ['p(95)<2000'],
    http_reqs: ['count==72'],
  },
};

export default function () {
  const page = 1 + (__ITER % 5);
  const response = http.get(origin + '/api/products?page=' + page + '&limit=10', { timeout: '5s' });
  check(response, {
    'correct visible catalog page': (r) =>
      r.status === 200 &&
      r.json('total') === 51 &&
      r.json('page') === page &&
      r.json('data').length === 10 &&
      r.json('data').every((row) => row.isAvailable),
  });
}
