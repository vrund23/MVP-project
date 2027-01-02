import api from './api.js';

// Keep the gateway off login, owner and cash-only pages. A failed load can be
// retried from the saved order without submitting a second checkout.
let loadingGateway;
export function loadGateway() {
  if (typeof window.Razorpay === 'function') return Promise.resolve(window.Razorpay);
  if (loadingGateway) return loadingGateway;
  loadingGateway = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    const finish = () => {
      clearTimeout(timer);
      script.onload = script.onerror = null;
      if (typeof window.Razorpay === 'function') return resolve(window.Razorpay);
      script.remove();
      reject(new Error('Could not load payment. Your order is saved. Retry from My Orders.'));
    };
    const timer = setTimeout(finish, 15000);
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.onload = script.onerror = finish;
    document.head.appendChild(script);
  }).finally(() => { loadingGateway = null; });
  return loadingGateway;
}

function hex(bytes) {
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
}

async function keyFor(body, storageKey) {
  const fresh = () => crypto.randomUUID?.() || hex(crypto.getRandomValues(new Uint8Array(16)));
  if (!storageKey || !crypto.subtle) return fresh();
  try {
    const fingerprint = hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)));
    const saved = JSON.parse(sessionStorage.getItem(storageKey));
    if (saved?.fingerprint === fingerprint && typeof saved.key === 'string') return saved.key;
    const key = fresh();
    sessionStorage.setItem(storageKey, JSON.stringify({ fingerprint, key }));
    return key;
  } catch {
    // Embedded browsers can block session storage. Retain an in-memory key.
    return fresh();
  }
}

// A checkout belongs to one signed-in customer. Only the random key and a digest
// of an unacknowledged cart may survive a refresh in this tab.
export function createCheckout(buyerId) {
  const storageKey = buyerId && 'm_checkout_' + buyerId;
  let attempt;
  const verification = new Map();
  const payments = new Map();

  async function place(payload) {
    const lines = payload.items.map(item => JSON.stringify(item)).sort();
    // Repricing either fulfillment method must preserve an uncertain checkout's key.
    const { deliveryQuote, expectedItemsPaise, ...choices } = payload;
    const body = JSON.stringify({ ...choices, items: lines });
    // Share the pending key even if two submits arrive before the digest finishes.
    if (attempt?.body !== body) attempt = { body, key: keyFor(body, storageKey) };
    const current = attempt;
    const result = await api.createOrder(payload, await current.key);
    if (!result?.success || !result.data?._id) throw new Error('Check My Orders before trying again.');
    if (attempt === current) {
      attempt = null;
      try { if (storageKey) sessionStorage.removeItem(storageKey); } catch { /* Storage unavailable. */ }
    }
    return result.data;
  }

  function pay(order, openCheckout) {
    const id = order._id;
    if (!payments.has(id)) {
      payments.set(id, processPayment(order, openCheckout).finally(() => payments.delete(id)));
    }
    return payments.get(id);
  }

  async function processPayment(order, openCheckout) {
    const orderId = order._id;
    // Once Razorpay returns a payment, only retry verification. Keep the signed
    // response in memory, scoped to its original order, never in browser storage.
    if (!verification.has(orderId)) {
      const gateway = await api.createRazorpayOrder(orderId);
      const data = gateway?.data;
      if (!gateway?.success || data?.internalOrderId !== orderId ||
          !data.keyId || !/^order_[A-Za-z0-9_]+$/.test(data.razorpayOrderId) ||
          data.currency !== 'INR' || !Number.isSafeInteger(data.amount) || data.amount <= 0 ||
          data.amount !== Math.round(order.pricing?.totalAmount * 100)) {
        throw new Error('Unable to confirm payment details. Refresh My Orders before trying again.');
      }
      const response = await openCheckout(data);
      verification.set(orderId, {
        internalOrderId: orderId,
        razorpay_order_id: response.razorpay_order_id,
        razorpay_payment_id: response.razorpay_payment_id,
        razorpay_signature: response.razorpay_signature,
      });
    }
    const result = await api.verifyPayment(verification.get(orderId));
    if (!result?.success || result.data?._id !== orderId || result.data.payment?.status !== 'paid') {
      throw new Error('Payment could not be verified.');
    }
    verification.delete(orderId);
    return result.data;
  }

  return { place, pay, needsVerification: id => verification.has(id) };
}

export function canPay(order) {
  return ['placed', 'confirmed'].includes(order.orderStatus) &&
    ['online_upi', 'card'].includes(order.payment?.method) && order.payment.status === 'pending';
}

// Match the bakery clock even when the customer's device uses another time zone.
// The API rechecks the current lead time and stock at checkout.
export function slotAvailable(date, startHour, leadHours, now = Date.now()) {
  if (!date) return true;
  const start = Date.parse(`${date}T${startHour}:00:00+05:30`);
  return start >= now + leadHours * 3600000;
}
