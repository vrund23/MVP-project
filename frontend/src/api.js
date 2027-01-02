import { stagingApi, mainApi } from './storefront.js';
// Deployed storefronts use their own /api route unless a separate API is configured.
const defaultApi = import.meta.env?.PROD ? '/api' : 'http://localhost:5000/api';
const BASE_URL = (import.meta.env?.VITE_API_URL?.trim() || defaultApi).replace(/\/+$/, '');

// Refresh cookies must be set on the storefront origin. Other data uses
// the matching Render API directly, with short-lived bearer credentials.
export const isStaging = import.meta.env?.PROD && BASE_URL === stagingApi;
const AUTH = isStaging ? '/staging-session-api'
  : import.meta.env?.PROD && BASE_URL === mainApi ? '/session-api' : BASE_URL + '/auth';
let access = null;
let pending;
const marker = 'm_session';
export const logoutTimeout = 15000;

// A pending sign-out survives reloads, but can never be used to restore a session.
export function sessionState() {
  const value = localStorage.getItem(marker);
  const ending = /^(logout(?:-all)?):(.+)$/.exec(value);
  return ending ? { ending: ending[1], id: ending[2] } : { id: value };
}

export function forgetAccess() {
  access = null;
}

// Access credentials live in this tab only. The marker coordinates account
// switches across tabs and has no authority to authenticate a request.
function accept(data) {
  if (data?.token && data.sessionId && data.user?.id && data.expiresIn > 0) {
    access = { token: data.token, id: data.sessionId, until: Date.now() + data.expiresIn * 1000 };
    localStorage.setItem(marker, access.id);
  }
  return data;
}

function clear(id) {
  if (access?.id === id) access = null;
  if (id && localStorage.getItem(marker) === id) {
    localStorage.removeItem(marker);
    window.dispatchEvent(new Event('session-expired'));
  }
}

async function send(url, options) {
  try {
    return await fetch(url, options);
  } catch {
    throw new Error(options?.method && options.method !== 'GET'
      ? 'No confirmation received. Check your connection and refresh before trying again.'
      : 'Could not reach the server. Check your connection and try again.');
  }
}

const exclusive = fn => globalThis.navigator?.locks
  ? navigator.locks.request('mcc-session', fn) : fn();

function signIn(path, body) {
  return exclusive(async () => accept(await handleResponse(await send(AUTH + path, {
    method: 'POST', credentials: 'include', redirect: 'error',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }))));
}

async function sessionPost(path, token, signal) {
  const options = { credentials: 'include', cache: 'no-store', redirect: 'error', signal };
  const { csrf } = await handleResponse(await send(AUTH + '/csrf', options));
  return handleResponse(await send(AUTH + path, {
    ...options, method: 'POST', body: '{}', keepalive: path.startsWith('/logout'),
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf,
      ...(token && { Authorization: 'Bearer ' + token }) },
  }));
}

function restore() {
  const { id, ending } = sessionState();
  if (!id || ending) return Promise.reject(new Error('Please sign in again.'));
  if (pending) return pending;
  pending = exclusive(async () => {
    try {
      if (localStorage.getItem(marker) !== id) throw new Error('Session changed. Reload this page.');
      const data = await sessionPost('/refresh');
      if (localStorage.getItem(marker) !== id) throw new Error('Session changed. Reload this page.');
      if (data.sessionId !== id || !data.token || !data.user?.id || !(data.expiresIn > 0)) {
        throw Object.assign(new Error('Please sign in again.'), { status: 401 });
      }
      return accept(data);
    } catch (error) {
      if (error.status === 401) clear(id);
      throw error;
    }
  }).finally(() => { pending = null; });
  return pending;
}

async function logout(all = false) {
  const { id, ending } = sessionState();
  if (!id) return;
  const action = all ? 'logout-all' : 'logout';
  if ((ending && ending !== action) || (access && access.id !== id)) throw new Error('Session changed.');
  const value = action + ':' + id;
  const previous = access;
  forgetAccess();
  localStorage.setItem(marker, value);
  window.dispatchEvent(new Event('session-expired'));

  return exclusive(async () => {
    if (localStorage.getItem(marker) !== value) return;
    const signal = AbortSignal.timeout(logoutTimeout);
    let token;
    if (action === 'logout-all') {
      // Renew only for revocation. Never restore the dashboard or publish the token.
      if (previous && previous.until > Date.now() + 15000) {
        token = previous.token;
      } else {
        const auth = await sessionPost('/refresh', null, signal);
        if (auth.sessionId !== id || !auth.token) throw new Error('Session changed.');
        token = auth.token;
      }
    }
    if (localStorage.getItem(marker) !== value) return;
    try {
      await sessionPost('/' + action, token, signal);
    } catch (error) {
      if (error.status !== 401 || action === 'logout-all') throw error;
    }
    if (localStorage.getItem(marker) === value) localStorage.removeItem(marker);
  });
}

// Refresh before sending. Never automatically replay a checkout or other write.
async function request(url, options) {
  if (!options?.headers?.Authorization) return send(url, options);
  const current = access;
  if (current && current.until <= Date.now() + 15000) await restore();
  if (current && (access?.id !== current.id || localStorage.getItem(marker) !== current.id)) {
    throw new Error('Session changed. Reload this page.');
  }
  const sent = access;
  options.headers.Authorization = 'Bearer ' + (sent?.token || '');
  const response = await send(url, { ...options, credentials: 'omit', redirect: 'error' });
  if (response.status === 401 && sent && sent === access) clear(sent.id);
  return response;
}

const authHeaders = () => ({ 'Content-Type': 'application/json', Authorization: true });
const noBodyAuthHeaders = () => ({ Authorization: true });

// ─── Unified Response Handler ────────────────────────────────────────────────
const handleResponse = async (res, validate, invalidMessage) => {
  if (res.status === 204 && !validate) return null;
  const type = res.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  let data;
  if (type === 'application/json' || type?.endsWith('+json')) {
    try {
      data = await res.json();
    } catch {
      // Never display parser errors or a partial response body to the customer.
    }
  }
  const isObject = data !== null && typeof data === 'object' && !Array.isArray(data);
  if (!res.ok || !isObject || data.success === false ||
      (validate && (data.success !== true || !validate(data.data)))) {
    // Only the application's error envelope carries a public message. A proxy
    // or an interrupted response may contain diagnostic text instead.
    const message = !res.ok && data?.success === false && typeof data.message === 'string' && data.message.trim();
    const error = new Error(message || invalidMessage || `Unexpected server response (HTTP ${res.status}).`);
    error.status = res.status;
    const requestId = res.headers.get('x-request-id');
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
      error.requestId = requestId;
      if (res.status >= 500 || res.ok) error.message += ` Reference ${requestId}`;
    }
    throw error;
  }
  return data;
};

// Do not replace a visible row until the server confirms that specific change.
function isOrder(order) {
  return typeof order?._id === 'string' && order._id.length > 0 &&
    typeof order.orderStatus === 'string' && Array.isArray(order.items) &&
    order.items.every(item => item && typeof item === 'object' && !Array.isArray(item));
}

const orderList = res => handleResponse(res, rows => Array.isArray(rows) && rows.every(isOrder),
  'Unable to load orders. Please refresh.');

const orderChange = (id, status, payment) => res => handleResponse(res, order =>
  isOrder(order) && order._id === id && (status == null || order.orderStatus === status) &&
  (payment == null || order.payment?.status === payment),
  'Unable to confirm the order change. Refresh orders before trying again.');

// ─── Filtered Query-String Builder ──────────────────────────────────────────
const qs = (params = {}) => {
  const str = new URLSearchParams(
    Object.fromEntries(Object.entries(params).filter(([, v]) => v !== '' && v != null))
  ).toString();
  return str ? `?${str}` : '';
};

// ─── API Surface ─────────────────────────────────────────────────────────────
const zonesResult = res => handleResponse(res, data => Number.isSafeInteger(data?.revision) &&
  Array.isArray(data.zones), 'Unable to confirm delivery zones.');

export const api = {
  getDeliveryZones: () => request(`${BASE_URL}/delivery/zones`, {
    headers: noBodyAuthHeaders(), cache: 'no-store',
  }).then(zonesResult),

  saveDeliveryZones: payload => request(`${BASE_URL}/delivery/zones`, {
    method: 'PUT', headers: authHeaders(), body: JSON.stringify(payload),
  }).then(zonesResult),

  deliveryQuote: payload => request(`${BASE_URL}/delivery/quote`, {
    method: 'POST', headers: authHeaders(), body: JSON.stringify(payload),
  }).then(res => handleResponse(res, data => Number.isSafeInteger(data?.itemsPaise) &&
    data.itemsPaise >= 0 && Number.isSafeInteger(data.feePaise) && data.feePaise >= 0 &&
    (data.freeFromPaise === null || Number.isSafeInteger(data.freeFromPaise)),
    'Unable to check delivery.')),


  // ── Auth ──────────────────────────────────────────────────────────────────
  register: payload => signIn('/register', payload),
  login: payload => signIn('/login', payload),
  verifyMfa: payload => signIn('/mfa', payload),
  restore, logout,

  // GET /api/auth/me  (protected)
  getMe: () =>
    request(`${BASE_URL}/auth/me`, { headers: noBodyAuthHeaders() }).then(handleResponse),

  // ── Products ──────────────────────────────────────────────────────────────
  // GET /api/products?category=&subcategory=&badge=&search=
  // Returns { success, count, data: Product[] }
  getProducts: (params = {}) =>
    request(`${BASE_URL}/products${qs(params)}`, { cache: 'no-cache' }).then(handleResponse),

  // The storefront always uses the public, visible-only catalog.
  getOwnerProducts: (params = {}) =>
    request(`${BASE_URL}/products/owner/catalog${qs(params)}`, {
      headers: noBodyAuthHeaders(),
      cache: 'no-store',
    }).then(handleResponse),

  // GET /api/products/:id
  getProductById: (id) =>
    request(`${BASE_URL}/products/${id}`, { cache: 'no-cache' }).then(handleResponse),

  // POST /api/products  (owner only)
  createProduct: (payload) =>
    request(`${BASE_URL}/products`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(payload),
    }).then(handleResponse),

  // PATCH /api/products/:id  (owner only)
  updateProduct: (id, payload) =>
    request(`${BASE_URL}/products/${id}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify(payload),
    }).then(handleResponse),

  // DELETE /api/products/:id  → soft-delete (isAvailable: false)  (owner only)
  deleteProduct: (id) =>
    request(`${BASE_URL}/products/${id}`, {
      method: 'DELETE',
      headers: noBodyAuthHeaders(),
    }).then(handleResponse),

  // ── Orders ────────────────────────────────────────────────────────────────
  // POST /api/orders  (authenticated)
  // Payload: { items:[{productId,variantId,quantity}], customizations, fulfillment, paymentMethod }
  // Returns { success, message, data: Order }
  createOrder: (payload, checkoutKey) =>
    request(`${BASE_URL}/orders`, {
      method: 'POST',
      headers: { ...authHeaders(), ...(checkoutKey && { 'Idempotency-Key': checkoutKey }) },
      body: JSON.stringify(payload),
    }).then(res => handleResponse(res, order => typeof order?._id === 'string' && !!order._id,
      'Unable to confirm checkout. Check My Orders before submitting again.')),

  // GET /api/orders/my-orders?page=&limit=  (authenticated customer)
  // Returns { success, count, total, page, limit, pages, data: Order[] }
  getMyOrders: ({ page, limit } = {}) =>
    request(`${BASE_URL}/orders/my-orders${qs({ page, limit })}`, {
      headers: noBodyAuthHeaders(),
    }).then(orderList),

  // GET /api/orders/:id  (owner OR the order's customer)
  getOrderById: (id) =>
    request(`${BASE_URL}/orders/${id}`, {
      headers: noBodyAuthHeaders(),
    }).then(handleResponse),

  jobSummary: () =>
    request(`${BASE_URL}/orders/jobs/summary`, { headers: noBodyAuthHeaders() })
      .then(res => handleResponse(res, data => Number.isSafeInteger(data?.failed) && data.failed >= 0)),

  getCustomers: (params = {}) =>
    request(`${BASE_URL}/orders/customers${qs(params)}`, {
      headers: noBodyAuthHeaders(), cache: 'no-store',
    }).then(res => handleResponse(res, Array.isArray)),

  // GET /api/orders?status=&date=&search=&page=&limit=&summary=  (owner only)
  // Returns { success, count, data: Order[] } — customer is populated
  getAllOrders: (params = {}) =>
    request(`${BASE_URL}/orders${qs(params)}`, {
      headers: noBodyAuthHeaders(),
    }).then(orderList),

  // PATCH /api/orders/:id  (owner only)
  // Body: { orderStatus?, paymentStatus? }
  updateOrderStatus: (id, orderStatus, paymentStatus) =>
    request(`${BASE_URL}/orders/${id}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify(
        Object.fromEntries(
          Object.entries({ orderStatus, paymentStatus }).filter(([, v]) => v != null)
        )
      ),
    }).then(orderChange(id, orderStatus, paymentStatus)),

  // PUT /api/orders/:id/cancellation  (owner or customer, only before in_kitchen)
  // Body: { reason? }
  cancelOrder: (id, reason) =>
    request(`${BASE_URL}/orders/${id}/cancellation`, {
      method: 'PUT',
      headers: authHeaders(),
      body: JSON.stringify({ reason }),
    }).then(orderChange(id, 'cancelled')),

  // ── Payments ──────────────────────────────────────────────────────────────
  // POST /api/payments/create-order  (authenticated)
  createRazorpayOrder: (orderId) =>
    request(`${BASE_URL}/payments/create-order`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ orderId }),
    }).then(handleResponse),

  // POST /api/payments/verify  (authenticated)
  verifyPayment: (payload) =>
    request(`${BASE_URL}/payments/verify`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(payload),
    }).then(handleResponse),

  // ── Uploads (owner only) ──────────────────────────────────────────────────
  // POST /api/upload/single  — multipart/form-data with field "image"
  uploadImage: (formData) =>
    request(`${BASE_URL}/upload/single`, {
      method: 'POST',
      headers: noBodyAuthHeaders(), // no Content-Type: browser sets multipart boundary
      body: formData,
    }).then(handleResponse),

  // DELETE /api/upload/:publicId  (owner only)
  deleteImage: (publicId) =>
    request(`${BASE_URL}/upload/${encodeURIComponent(publicId)}`, {
      method: 'DELETE',
      headers: noBodyAuthHeaders(),
    }).then(handleResponse),
};

export default api;

