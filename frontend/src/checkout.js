import api from './api.js';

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

  async function place(payload) {
    const lines = payload.items.map(item => JSON.stringify(item)).sort();
    // A refreshed fee must keep the same retry key after an uncertain response.
    const { deliveryQuote, ...choices } = payload;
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

  async function pay(orderId, openCheckout) {
    // Once Razorpay returns a payment, only retry verification. Keep the signed
    // response in memory, scoped to its original order, never in browser storage.
    if (!verification.has(orderId)) {
      const gateway = await api.createRazorpayOrder(orderId);
      if (!gateway?.success) throw new Error('Unable to start payment.');
      const response = await openCheckout(gateway.data);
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
