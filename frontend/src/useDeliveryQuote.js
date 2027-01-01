import { useEffect, useState } from 'react';
import api from './api';

export default function useDeliveryQuote(cart, pincode, enabled, subtotal) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState(null);
  const valid = enabled && /^[1-9]\d{5}$/.test(pincode) && cart.length > 0;

  useEffect(() => {
    setResult(null);
    if (!valid) return;
    let current = true;
    const request = { cart, pincode, revision };
    const timer = setTimeout(async () => {
      try {
        const items = cart.map(({ productId, variantId, quantity }) => ({ productId, variantId, quantity }));
        const { data } = await api.deliveryQuote({ pincode, items });
        if (data.itemsPaise !== subtotal) {
          throw new Error('A product price changed. Remove the affected item and add it again to update your cart.');
        }
        if (current) setResult({ ...request, quote: data });
      } catch (error) {
        if (current) setResult({ ...request, error: error.message || 'Unable to check delivery.' });
      }
    }, 300);
    return () => { current = false; clearTimeout(timer); };
  }, [valid, cart, pincode, revision, subtotal]);

  // Invalidate a displayed fee synchronously, before the next effect runs.
  const match = valid && result?.cart === cart && result.pincode === pincode && result.revision === revision;
  const refresh = () => setRevision(n => n + 1);
  if (!valid) return { refresh, message: 'Enter a six-digit Indian PIN code to check delivery.' };
  if (!match) return { refresh, message: 'Checking delivery…' };
  if (result.error) return { refresh, message: result.error, retry: true };
  const { freeFromPaise, feePaise } = result.quote;
  const message = feePaise === 0 ? 'Free delivery to this PIN code.' :
    freeFromPaise !== null ? `Add ₹${(freeFromPaise - subtotal) / 100} more for free delivery.` : 'Delivery is available.';
  return { refresh, quote: result.quote, message };
}
