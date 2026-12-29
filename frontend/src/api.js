// frontend/src/api.js
// Deployed storefronts use their own /api route unless a separate API is configured.
const defaultApi = import.meta.env?.PROD ? '/api' : 'http://localhost:5000/api';
const BASE_URL = (import.meta.env?.VITE_API_URL?.trim() || defaultApi).replace(/\/+$/, '');

// ─── Token Helpers ──────────────────────────────────────────────────────────
const getToken = () => localStorage.getItem('m_token');

async function request(url, options) {
  const authorization = options?.headers?.Authorization;
  let response;
  try {
    response = await fetch(url, options);
  } catch {
    // A disconnected client cannot tell whether a write committed.
    throw new Error(options?.method && options.method !== 'GET'
      ? 'No confirmation received. Check your connection and refresh before trying again.'
      : 'Could not reach the server. Check your connection and try again.');
  }
  // A delayed response from an earlier session must not sign out a new user.
  if (response.status === 401 && authorization && authorization === `Bearer ${getToken()}`) {
    localStorage.removeItem('m_token');
    window.dispatchEvent(new Event('session-expired'));
  }
  return response;
}

/** Headers for requests WITH a JSON body (POST / PATCH / PUT) */
const authHeaders = () => ({
  'Content-Type': 'application/json',
  Authorization: `Bearer ${getToken()}`,
});

/** Headers for requests WITHOUT a body (GET / DELETE) */
const noBodyAuthHeaders = () => ({
  Authorization: `Bearer ${getToken()}`,
});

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
export const api = {
  // ── Auth ──────────────────────────────────────────────────────────────────
  // POST /api/auth/register
  register: (payload) =>
    request(`${BASE_URL}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(handleResponse),

  // POST /api/auth/login  → { success, token, user: { id, name, email, role } }
  login: (payload) =>
    request(`${BASE_URL}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(handleResponse),

  // GET /api/auth/me  (protected)
  getMe: () =>
    request(`${BASE_URL}/auth/me`, { headers: noBodyAuthHeaders() }).then(handleResponse),

  // ── Products ──────────────────────────────────────────────────────────────
  // GET /api/products?category=&subcategory=&badge=&search=
  // Returns { success, count, data: Product[] }
  getProducts: (params = {}) =>
    request(`${BASE_URL}/products${qs(params)}`, { cache: 'no-cache' }).then(handleResponse),

  // The storefront always uses the public, visible-only catalog.
  getOwnerProducts: () =>
    request(`${BASE_URL}/products/owner/catalog`, {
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

  // GET /api/orders?status=&date=  (owner only)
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
      headers: { Authorization: `Bearer ${getToken()}` }, // no Content-Type: browser sets multipart boundary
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

