import { Pages, Search, ProductImage } from './ListControls';
import { useState, useEffect } from 'react';
import api from '../api';
import useDeliveryQuote from '../useDeliveryQuote';
import { createCheckout, canPay, slotAvailable, loadGateway } from '../checkout';
import ConfirmAction from './ConfirmAction';

// ─── Brand Tokens ────────────────────────────────────────────────────────────
const C = {
  canvas:     '#FAF7F2',
  dark:       '#2B1E16',
  darkAlt:    '#3B2820',
  cta:        '#C86A28',
  gold:       '#D4AF37',
  goldMuted:  '#CBB279',
  muted:      '#8A7060',
  cardBg:     '#FFFFFF',
  border:     '#E8DDD5',
  cream:      '#FDFAF7',
};

// ─── Helpers ─────────────────────────────────────────────────────────────────
const categoryEmoji = { cakes: '🍰', chocolates: '🍫', hampers: '🎁' };

const STATUS_META = {
  placed:            { label: 'Order Placed',          bg: '#FFF9C4', color: '#F57F17' },
  confirmed:         { label: 'Confirmed',              bg: '#E3F2FD', color: '#1565C0' },
  in_kitchen:        { label: 'In Kitchen 🍳',          bg: '#FFF3E0', color: '#E65100' },
  ready_for_pickup:  { label: 'Ready for Pickup 📦',   bg: '#E8F5E9', color: '#2E7D32' },
  out_for_delivery:  { label: 'Out for Delivery 🚚',   bg: '#E0F7FA', color: '#00695C' },
  delivered:         { label: 'Delivered ✅',           bg: '#E8F5E9', color: '#1B5E20' },
  cancelled:         { label: 'Cancelled',              bg: '#FFEBEE', color: '#B71C1C' },
};

const TIME_SLOTS = [
  { value: 'morning_10_13',   startHour: 10, label: 'Morning (10 AM – 1 PM)' },
  { value: 'afternoon_14_17', startHour: 14, label: 'Afternoon (2 PM – 5 PM)' },
  { value: 'evening_18_21',   startHour: 18, label: 'Evening (6 PM – 9 PM)' },
];

const bakeryCalendar = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Kolkata' });
const linePaise = item => Math.round(item.price * 100) * item.quantity;

const historyButton = disabled => ({
  border: `1px solid ${disabled ? C.border : C.cta}`, background: C.cardBg,
  color: disabled ? C.muted : C.dark, borderRadius: 8, padding: '9px 14px',
  fontWeight: 600, cursor: disabled ? 'default' : 'pointer',
});

function fmtDate(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' });
}

function fmtOrderId(id) {
  return id ? `#${String(id).slice(-8).toUpperCase()}` : '';
}

// ─── ProductCard ──────────────────────────────────────────────────────────────
function ProductCard({ product, onAddToCart, priority, cart }) {
  const [selIdx, setSelIdx] = useState(0);
  const variant = product.variants[selIdx] || product.variants[0];
  const outOfStock = !Number.isSafeInteger(variant?.stock) || variant.stock < 1;
  const limitReached = outOfStock || cart.some(item => item.productId === product._id &&
    item.variantId === variant.variantId && item.quantity >= variant.stock);

  return (
    <div style={{
      background: C.cardBg,
      borderRadius: 16,
      border: `1px solid ${C.border}`,
      overflow: 'hidden',
      display: 'flex',
      flexDirection: 'column',
      boxShadow: '0 2px 8px rgba(43,30,22,0.07)',
      transition: 'box-shadow 0.2s',
    }}>
      {/* Image */}
      <div style={{ position: 'relative', aspectRatio: '4 / 3', width: '100%', overflow: 'hidden', backgroundColor: '#F3ECE3', flexShrink: 0 }}>
        {variant?.imageUrl ? (
          <ProductImage priority={priority}
            src={variant.imageUrl}
            alt={product.title}
            style={{ width: '100%', height: '100%', objectFit: 'cover', objectPosition: 'center', display: 'block' }}
          />
        ) : (
          <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 64 }}>
            {categoryEmoji[product.category] || '🛍️'}
          </div>
        )}
        {/* Badge */}
        {product.badge && (
          <span style={{
            position: 'absolute', top: 10, left: 10,
            background: C.gold, color: C.dark,
            fontSize: 11, fontWeight: 700, padding: '3px 10px',
            borderRadius: 999, letterSpacing: 0.3,
          }}>{product.badge}</span>
        )}
        {/* Lead time */}
        {product.leadTimeHours > 0 && (
          <span style={{
            position: 'absolute', top: 10, right: 10,
            background: '#FFF3E0', color: C.cta,
            fontSize: 11, fontWeight: 600, padding: '3px 8px', borderRadius: 999,
          }}>⏱ {product.leadTimeHours}h prep</span>
        )}
        {/* Out of stock overlay */}
        {outOfStock && (
          <div style={{
            position: 'absolute', inset: 0,
            background: 'rgba(43,30,22,0.55)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>
            <span style={{ color: '#fff', fontWeight: 700, fontSize: 16, letterSpacing: 1 }}>Out of Stock</span>
          </div>
        )}
      </div>

      {/* Body */}
      <div style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: 8, flex: 1 }}>
        {/* Title */}
        <div style={{ fontWeight: 700, fontSize: 15, color: C.dark, lineHeight: 1.3 }}>{product.title}</div>

        {/* Description */}
        <div style={{
          fontSize: 13, color: C.muted, lineHeight: 1.5,
          display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden',
        }}>{product.description}</div>

        {/* Dietary tags */}
        {product.dietaryTags?.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
            {product.dietaryTags.map(tag => (
              <span key={tag} style={{
                background: '#E8F5E9', color: '#2E7D32',
                fontSize: 11, fontWeight: 600, padding: '2px 8px', borderRadius: 999,
              }}>{tag}</span>
            ))}
          </div>
        )}

        {/* Variant selector */}
        {product.variants.length > 1 && (
          <select
            value={selIdx}
            onChange={e => setSelIdx(Number(e.target.value))}
            style={{
              width: '100%', padding: '7px 10px', borderRadius: 8,
              border: `1px solid ${C.border}`, background: C.canvas,
              color: C.dark, fontSize: 13, cursor: 'pointer', outline: 'none',
            }}
          >
            {product.variants.map((v, i) => (
              <option key={v.variantId} value={i}>{v.label} · {v.weight}</option>
            ))}
          </select>
        )}

        {/* Price row */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 4 }}>
          <span style={{ fontSize: 20, fontWeight: 800, color: C.cta }}>₹{variant?.price ?? '—'}</span>
          {variant && variant.stock > 0 && variant.stock <= 5 && (
            <span style={{ fontSize: 12, color: '#E65100', fontWeight: 600 }}>Only {variant.stock} left!</span>
          )}
          {variant && variant.stock > 5 && (
            <span style={{ fontSize: 12, color: C.muted }}>In stock</span>
          )}
        </div>

        {/* Add to Cart */}
        <button
          disabled={limitReached}
          onClick={() => onAddToCart(product, variant)}
          style={{
            marginTop: 'auto',
            background: limitReached ? C.muted : C.cta,
            color: '#fff',
            border: 'none', borderRadius: 10,
            padding: '10px 0', fontWeight: 700, fontSize: 14,
            cursor: limitReached ? 'not-allowed' : 'pointer',
            width: '100%', letterSpacing: 0.3,
            transition: 'opacity 0.15s',
          }}
        >{outOfStock ? 'Sold Out' : limitReached ? 'All available stock in cart' : 'Add to Cart'}</button>
      </div>
    </div>
  );
}

// ─── CheckoutSuccess ──────────────────────────────────────────────────────────
function CheckoutSuccess({ order, emailEnabled, onViewOrders }) {
  return (
    <div style={{
      background: '#F1FFF6', border: '1.5px solid #A5D6A7',
      borderRadius: 16, padding: 32, textAlign: 'center',
      display: 'flex', flexDirection: 'column', gap: 14, alignItems: 'center',
    }}>
      <div style={{ fontSize: 48 }}>🎉</div>
      <div style={{ fontWeight: 800, fontSize: 20, color: '#1B5E20' }}>Order Placed Successfully!</div>
      <div style={{ fontSize: 15, color: '#2E7D32' }}>
        Your order <strong>{fmtOrderId(order._id)}</strong> has been received.
      </div>
      <div style={{ fontSize: 13, color: C.muted }}>
        {emailEnabled ? 'Track your order in My Orders.' : 'Order emails are disabled. Check My Orders for updates.'}
      </div>
      <button
        onClick={onViewOrders}
        style={{
          background: C.cta, color: '#fff', border: 'none',
          borderRadius: 10, padding: '10px 28px',
          fontWeight: 700, fontSize: 14, cursor: 'pointer', marginTop: 8,
        }}
      >📋 View My Orders</button>
    </div>
  );
}

// ─── Main Component ───────────────────────────────────────────────────────────
export default function CustomerView({ user }) {
  const [activeTab, selectTab] = useState('cakes');
  const [productPage, setProductPage] = useState(1);
  const [productPages, setProductPages] = useState(1);
  const [search, setSearch] = useState('');
  const setActiveTab = tab => {
    if (tab !== activeTab) {
      setProductPage(1);
      setSearch('');
      selectTab(tab);
    }
  };

  // Products
  const [products, setProducts]     = useState([]);
  const [prodLoading, setProdLoading] = useState(false);
  const [prodError, setProdError]   = useState('');
  const [prodRetry, setProdRetry] = useState(0);

  // Cart
  const [cart, setCart] = useState([]);

  // Orders
  const [cancelId, setCancelId] = useState(null);
  const [orders, setOrders]         = useState([]);
  const [orderPage, setOrderPage] = useState(1);
  const [orderPages, setOrderPages] = useState(1);
  const [ordLoading, setOrdLoading] = useState(true);
  const [ordError, setOrdError] = useState('');
  const [orderRetry, setOrderRetry] = useState(0);

  // Checkout form state
  const [fulfillMethod, setFulfillMethod]   = useState('delivery');
  const [deliveryDate,  setDeliveryDate]    = useState('');
  const [timeSlot,      setTimeSlot]        = useState('');
  const [cakeMessage,   setCakeMessage]     = useState('');
  const [greetingNote,  setGreetingNote]    = useState('');
  const [dietaryNote,   setDietaryNote]     = useState('');
  const [recipientName, setRecipientName]   = useState('');
  const [recipientPhone,setRecipientPhone]  = useState('');
  const [street,        setStreet]          = useState('');
  const [city,          setCity]            = useState('');
  const [pincode,       setPincode]         = useState('');
  const [paymentMethod, setPaymentMethod]   = useState('cod');
  const onlinePayments = user?.capabilities?.onlinePayments !== false;
  const [checkoutError, setCheckoutError]   = useState('');
  const [checkoutLoading, setCheckoutLoading] = useState(false);
  const [checkout] = useState(() => createCheckout(user?.id || user?._id));
  const [payingId, setPayingId] = useState(null);
  const [paymentError, setPaymentError] = useState(null);
  const [placedOrder,   setPlacedOrder]     = useState(null);

  // ── Fetch products ──────────────────────────────────────────────────────────
  useEffect(() => {
    if (!['cakes', 'chocolates', 'hampers'].includes(activeTab)) return;
    let current = true;
    setProdLoading(true);
    setProdError('');
    setProducts([]);
    api.getProducts({ category: activeTab, search, page: productPage, limit: 12 })
      .then(res => {
        if (!current) return;
        if (!res?.success || !Array.isArray(res.data) ||
            !res.data.every(p => p?._id && Array.isArray(p.variants) && p.variants.every(v => v?.variantId))) {
          throw new Error('Unable to load products.');
        }
        const pages = Math.max(1, res.pages || 1);
        setProductPages(pages);
        if (productPage > pages) setProductPage(pages);
        else setProducts(res.data);
      })
      .catch(err => {
        if (current) setProdError(err.message || 'Unable to load products.');
      })
      .finally(() => { if (current) setProdLoading(false); });
    return () => { current = false; };
  }, [activeTab, prodRetry, search, productPage]);

  // ── Fetch orders ────────────────────────────────────────────────────────────
  useEffect(() => {
    setOrdLoading(true);
    if (activeTab !== 'orders') return;
    let current = true;
    setOrdError('');
    api.getMyOrders({ page: orderPage, limit: 20 })
      .then(res => {
        if (!current) return;
        if (!res?.success || !Array.isArray(res.data)) throw new Error('Unable to load your orders.');
        const pages = Number.isSafeInteger(res.pages) ? Math.max(1, res.pages) : 1;
        setOrderPages(pages);
        if (orderPage > pages) {
          setOrderPage(pages);
          return;
        }
        setOrders(res.data);
        setOrdLoading(false);
      })
      .catch(err => {
        if (!current) return;
        setOrdError(err.message || 'Unable to load your orders.');
        setOrdLoading(false);
      });
    return () => { current = false; };
  }, [activeTab, orderPage, orderRetry]);

  // ── Cart helpers ────────────────────────────────────────────────────────────
  const handleAddToCart = (product, variant) => {
    setPlacedOrder(null);
    setCart(prev => {
      const idx = prev.findIndex(
        item => item.productId === product._id && item.variantId === variant.variantId
      );
      const quantity = (prev[idx]?.quantity ?? 0) + 1;
      if (quantity > variant.stock) return prev;
      const line = {
        productId:    product._id,
        variantId:    variant.variantId,
        title:        product.title,
        variantLabel: variant.label,
        weight:       variant.weight,
        price:        variant.price,
        quantity,
        stock:        variant.stock,
        leadTimeHours: product.leadTimeHours ?? 0,
        imageUrl:     variant.imageUrl || '',
      };
      return idx === -1 ? [...prev, line] : prev.map((item, i) => i === idx ? line : item);
    });
  };

  const changeQty = (idx, delta) => {
    setCart(prev => {
      const updated = [...prev];
      const newQty = updated[idx].quantity + delta;
      if (newQty > updated[idx].stock) return prev;
      if (newQty <= 0) {
        return updated.filter((_, i) => i !== idx);
      }
      updated[idx] = { ...updated[idx], quantity: newQty };
      return updated;
    });
  };

  const removeItem = (idx) => setCart(prev => prev.filter((_, i) => i !== idx));

  const itemsPaise = cart.reduce((sum, item) => sum + linePaise(item), 0);
  const leadHours = cart.reduce((max, item) => Math.max(max, item.leadTimeHours), 0);
  const available = slot => slotAvailable(deliveryDate, slot.startHour, leadHours);
  const itemsTotal = itemsPaise / 100;
  const delivery = fulfillMethod === 'delivery';
  const { quote, refresh, message, retry } = useDeliveryQuote(
    cart, pincode.trim(), delivery && activeTab === 'cart', itemsPaise,
  );
  const awaitingFee = delivery && !quote;
  const feePaise = delivery ? quote?.feePaise : 0;
  const grandTotal = awaitingFee ? null : (itemsPaise + feePaise) / 100;
  const cartCount   = cart.reduce((s, i) => s + i.quantity, 0);

  // ── Form reset helper ────────────────────────────────────────────────────────
  const resetCheckoutForm = () => {
    setOrderPage(1);
    setDeliveryDate(''); setTimeSlot(''); setCakeMessage('');
    setGreetingNote(''); setDietaryNote(''); setRecipientName('');
    setRecipientPhone(''); setStreet(''); setCity(''); setPincode('');
    setPaymentMethod('cod');
  };

  // ── Build order payload ─────────────────────────────────────────────────────
  const buildOrderPayload = () => ({
    ...(delivery ? { deliveryQuote: { itemsPaise, feePaise } } : { expectedItemsPaise: itemsPaise }),
    items: cart.map(item => ({
      productId: item.productId,
      variantId: item.variantId,
      quantity:  item.quantity,
    })),
    customizations: {
      cakeMessage:          cakeMessage.trim(),
      greetingCardMessage:  greetingNote.trim(),
      dietaryNote:          dietaryNote.trim(),
    },
    fulfillment: {
      method:       fulfillMethod,
      deliveryDate: new Date(deliveryDate).toISOString(),
      timeSlot,
      shippingAddress: fulfillMethod === 'delivery' ? {
        recipientName:  recipientName.trim(),
        recipientPhone: recipientPhone.trim(),
        street:         street.trim(),
        city:           city.trim(),
        pincode:        pincode.trim(),
      } : undefined,
    },
    paymentMethod: onlinePayments ? paymentMethod : 'cod',
  });

  // ── Razorpay checkout modal ─────────────────────────────────────────────────
  const openRazorpayCheckout = async (rzpData, internalOrder) => {
    const Razorpay = await loadGateway();
    return new Promise((resolve, reject) => {
      const options = {
        key:         rzpData.keyId,
        amount:      rzpData.amount,
        currency:    rzpData.currency,
        order_id:    rzpData.razorpayOrderId,
        name:        'M Chocolates & Cakes',
        description: `Order ${fmtOrderId(internalOrder._id)}`,
        image:       '',
        prefill: {
          name:    user?.name  || '',
          email:   user?.email || '',
        },
        theme: { color: '#C86A28' },
        handler: (response) => {
          // Payment successful — response contains razorpay_payment_id, razorpay_order_id, razorpay_signature
          resolve(response);
        },
        modal: {
          ondismiss: () => {
            reject(new Error('Payment window closed. Your order is saved.'));
          },
        },
      };

      // Razorpay can retry a failed payment inside the same window. Only settle
      // on success or dismissal so a later success still reaches verification.
      new Razorpay(options).open();
    });
  };

  const payOrder = async order => {
    setPayingId(order._id);
    setPaymentError(null);
    try {
      const paid = await checkout.pay(order, data => openRazorpayCheckout(data, order));
      setOrders(prev => prev.map(row => row._id === paid._id ? paid : row));
      return paid;
    } catch (error) {
      const message = checkout.needsVerification(order._id)
        ? 'Payment verification is pending. Retry verification here. If your account was debited, do not pay again.' +
          (error.requestId ? ' Reference ' + error.requestId : '')
        : error.message || 'Unable to start payment. Your order is saved.';
      setPaymentError({ id: order._id, message });
      return null;
    } finally {
      setPayingId(null);
    }
  };

  // ── Place order (COD or Online) ─────────────────────────────────────────────
  const handlePlaceOrder = async (e) => {
    e.preventDefault();
    if (checkoutLoading || payingId || awaitingFee) return;
    setCheckoutError('');

    if (cart.length === 0) { setCheckoutError('Your cart is empty.'); return; }
    if (!deliveryDate)     { setCheckoutError('Please select a delivery/pickup date.'); return; }
    if (!TIME_SLOTS.some(slot => slot.value === timeSlot && available(slot))) {
      setCheckoutError('Choose an available time slot for this cart.');
      return;
    }
    if (fulfillMethod === 'delivery') {
      if (![recipientName, recipientPhone, street, city, pincode].every(value => value.trim())) {
        setCheckoutError('Please fill in all delivery address fields.'); return;
      }
      if (!/^(?:0|\+?91)?\d{10}$/.test(recipientPhone.trim().replace(/[ -]/g, '')) ||
          !/^\d{6}$/.test(pincode.trim())) {
        setCheckoutError('Enter a 10-digit mobile number and a six-digit PIN code.'); return;
      }
    }

    setCheckoutLoading(true);
    setPaymentError(null);
    try {
      const created = await checkout.place(buildOrderPayload());
      // The order already owns its stock. A dismissed or unavailable payment
      // window must leave a payable order, never a second checkout submission.
      // An idempotent replay can return the original reservation after a fee
      // or price change. Let the buyer review that saved amount before paying.
      const payable = canPay(created);
      const matchesCart = Math.round(created.pricing?.totalAmount * 100) === itemsPaise + feePaise;
      if (payable && !matchesCart) {
        setPaymentError({ id: created._id, message: 'Your saved order has a different total. Review it before paying.' });
      }
      const saved = payable && onlinePayments && matchesCart ? await payOrder(created) : created;
      setCart([]);
      resetCheckoutForm();
      if (!saved || saved.orderStatus === 'cancelled' ||
          (saved.payment?.method !== 'cod' && saved.payment?.status !== 'paid')) {
        setActiveTab('orders');
      } else {
        setPlacedOrder(saved);
      }
    } catch (err) {
      if (delivery && [409, 422].includes(err.status)) refresh();
      setCheckoutError(err?.status ? err.message : 'Order status unknown. Check My Orders or submit the same cart again.');
    } finally {
      setCheckoutLoading(false);
    }
  };

  // ── Cancel order ────────────────────────────────────────────────────────────
  const handleCancelOrder = async () => {
    const { data } = await api.cancelOrder(cancelId, 'Cancelled by customer');
    setOrders(prev => prev.map(order => order._id === cancelId ? data : order));
  };

  // ── Styles ──────────────────────────────────────────────────────────────────
  const tabBarStyle = {
    position: 'sticky', top: 0, zIndex: 100,
    background: C.canvas, borderBottom: `1px solid ${C.border}`,
    display: 'flex', gap: 8, padding: '12px 24px',
    overflowX: 'auto',
  };

  const tabStyle = (id) => ({
    padding: '8px 18px', borderRadius: 999, fontSize: 14, fontWeight: 600,
    cursor: 'pointer', whiteSpace: 'nowrap', letterSpacing: 0.2,
    border: activeTab === id ? 'none' : `1.5px solid ${C.border}`,
    background:  activeTab === id ? C.dark   : 'transparent',
    color:       activeTab === id ? '#fff'   : C.darkAlt,
    transition:  'all 0.18s',
    display: 'flex', alignItems: 'center', gap: 6,
  });

  const inputStyle = {
    width: '100%', padding: '9px 12px', borderRadius: 8, fontSize: 14,
    border: `1px solid ${C.border}`, background: '#fff', color: C.dark,
    outline: 'none', boxSizing: 'border-box',
  };

  const labelStyle = {
    fontSize: 13, fontWeight: 600, color: C.dark, marginBottom: 4, display: 'block',
  };

  const sectionLabelStyle = {
    fontSize: 13, fontWeight: 700, color: C.gold,
    textTransform: 'uppercase', letterSpacing: 0.8, marginBottom: 8,
  };

  const pillToggleStyle = (active) => ({
    padding: '8px 18px', borderRadius: 999, fontSize: 13, fontWeight: 600,
    cursor: 'pointer',
    border: `1.5px solid ${active ? C.cta : C.border}`,
    background: active ? '#FFF3E0' : 'transparent',
    color: active ? C.cta : C.muted,
    transition: 'all 0.15s',
  });

  // ─── Render ─────────────────────────────────────────────────────────────────
  const tabs = [
    { id: 'cakes',      label: '🍰 Cakes' },
    { id: 'chocolates', label: '🍫 Chocolates' },
    { id: 'hampers',    label: '🎁 Hampers' },
    { id: 'cart',       label: null },
    { id: 'orders',     label: '📋 My Orders' },
  ];

  return (
    <div style={{ minHeight: '100vh', background: C.canvas, fontFamily: "'Segoe UI', system-ui, sans-serif" }}>

      {cancelId && (
        <ConfirmAction title="Cancel order?" action="Confirm cancellation"
          onDismiss={() => setCancelId(null)} onConfirm={handleCancelOrder}>
          Cancel order #{cancelId.slice(-8).toUpperCase()}? This cannot be undone.
        </ConfirmAction>
      )}
      {/* ── Navigation ── */}
      <div style={tabBarStyle}>
        {tabs.map(tab => {
          if (tab.id === 'cart') {
            return (
              <button key="cart" disabled={checkoutLoading || !!payingId} onClick={() => setActiveTab('cart')} style={tabStyle('cart')}>
                🛒 Cart
                {cartCount > 0 && (
                  <span style={{
                    background: C.cta, color: '#fff',
                    fontSize: 11, fontWeight: 800,
                    borderRadius: 999, minWidth: 20, height: 20,
                    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                    padding: '0 5px',
                  }}>{cartCount}</span>
                )}
              </button>
            );
          }
          return (
            <button key={tab.id} disabled={checkoutLoading || !!payingId} onClick={() => setActiveTab(tab.id)} style={tabStyle(tab.id)}>
              {tab.label}
            </button>
          );
        })}

        {/* Greeting */}
        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', fontSize: 13, color: C.muted, whiteSpace: 'nowrap' }}>
          👋 {user?.name || 'Guest'}
        </div>
      </div>

      {/* ── Page Content ── */}
      <div style={{ maxWidth: 1200, margin: '0 auto', padding: '28px 20px 60px' }}>

        {/* ══ PRODUCT TABS ══ */}
        {['cakes', 'chocolates', 'hampers'].includes(activeTab) && (
          <div>
            <h2 style={{ color: C.dark, fontWeight: 800, fontSize: 22, marginBottom: 20 }}>
              {categoryEmoji[activeTab]} {activeTab.charAt(0).toUpperCase() + activeTab.slice(1)}
            </h2>

            <Search key={activeTab + ':' + search} label="Search this category" value={search}
              onSearch={value => { setSearch(value); setProductPage(1); }} />
            {prodLoading && (
              <div style={{ textAlign: 'center', padding: 60, color: C.muted, fontSize: 16 }}>
                Loading delicious treats…
              </div>
            )}

            {!prodLoading && prodError && (
              <div role="alert" style={{ color: C.dark, marginBottom: 20, overflowWrap: 'anywhere' }}>
                {prodError}{' '}
                <button type="button" style={historyButton(false)} onClick={() => setProdRetry(n => n + 1)}>
                  Retry catalog
                </button>
              </div>
            )}

            {!prodLoading && !prodError && products.length === 0 && (
              <div style={{ textAlign: 'center', padding: 80, color: C.muted }}>
                <div style={{ fontSize: 48, marginBottom: 12 }}>{categoryEmoji[activeTab]}</div>
                <div style={{ fontSize: 16, fontWeight: 600 }}>{search ? 'No matching products.' : 'No products available right now.'}</div>
                <div style={{ fontSize: 13, marginTop: 6 }}>{search ? 'Try another search or clear the filter.' : 'Check back soon!'}</div>
              </div>
            )}

            {!prodLoading && !prodError && products.length > 0 && (
              <div style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(min(280px, 100%), 1fr))',
                gap: 24,
              }}>
                {products.map((product, index) => (
                  <ProductCard priority={index === 0}
                    key={product._id}
                    product={product}
                    cart={cart}
                    onAddToCart={handleAddToCart}
                  />
                ))}
              </div>
            )}
            {!prodLoading && !prodError && <Pages label="Storefront pages" page={productPage}
              pages={productPages} onPage={setProductPage} />}
          </div>
        )}

        {/* ══ CART TAB ══ */}
        {activeTab === 'cart' && (
          <div>
            <h2 style={{ color: C.dark, fontWeight: 800, fontSize: 22, marginBottom: 20 }}>🛒 Your Cart</h2>

            {cart.length === 0 && !placedOrder && (
              <div style={{ textAlign: 'center', padding: 80, color: C.muted }}>
                <div style={{ fontSize: 56, marginBottom: 14 }}>🛒</div>
                <div style={{ fontSize: 16, fontWeight: 600, marginBottom: 8 }}>Your cart is empty</div>
                <div style={{ fontSize: 13, marginBottom: 20 }}>Browse our delicious selection and add something sweet!</div>
                <button
                  onClick={() => setActiveTab('cakes')}
                  style={{ background: C.cta, color: '#fff', border: 'none', borderRadius: 10, padding: '10px 28px', fontWeight: 700, fontSize: 14, cursor: 'pointer' }}
                >
                  🍰 Browse Cakes
                </button>
              </div>
            )}

            {placedOrder && cart.length === 0 && (
              <CheckoutSuccess order={placedOrder} emailEnabled={user?.capabilities?.transactionalEmail !== false}
                onViewOrders={() => { setPlacedOrder(null); setActiveTab('orders'); }} />
            )}

            {cart.length > 0 && (
              <div className="checkout-grid">

                {/* Left — Cart Items */}
                <div style={{ background: C.cardBg, borderRadius: 16, border: `1px solid ${C.border}`, overflow: 'hidden' }}>
                  <div style={{ padding: '16px 20px', borderBottom: `1px solid ${C.border}`, fontWeight: 700, fontSize: 15, color: C.dark }}>
                    {cartCount} item{cartCount !== 1 ? 's' : ''}
                  </div>
                  {cart.map((item, idx) => (
                    <div
                      key={`${item.productId}-${item.variantId}`}
                      style={{
                        display: 'flex', flexWrap: 'wrap', gap: 14, alignItems: 'center',
                        padding: '14px 20px',
                        borderBottom: idx < cart.length - 1 ? `1px solid ${C.border}` : 'none',
                      }}
                    >
                      {/* Thumbnail */}
                      {item.imageUrl ? (
                        <ProductImage thumbnail src={item.imageUrl} alt={item.title}
                          style={{ width: 60, height: 60, borderRadius: 8, objectFit: 'cover', flexShrink: 0 }} />
                      ) : (
                        <div style={{ width: 60, height: 60, borderRadius: 8, background: '#F3EDE5', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 28, flexShrink: 0 }}>
                          🍫
                        </div>
                      )}

                      {/* Info */}
                      <div style={{ flex: '1 1 140px', minWidth: 0, overflowWrap: 'anywhere' }}>
                        <div style={{ fontWeight: 700, fontSize: 14, color: C.dark, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{item.title}</div>
                        <div style={{ fontSize: 12, color: C.muted }}>{item.variantLabel} · {item.weight}</div>
                        <div style={{ fontSize: 13, color: C.cta, fontWeight: 700, marginTop: 2 }}>₹{item.price}</div>
                      </div>

                      {/* Qty Controls */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                        <button disabled={checkoutLoading} onClick={() => changeQty(idx, -1)}
                          style={{ width: 28, height: 28, borderRadius: 8, border: `1px solid ${C.border}`, background: '#fff', cursor: 'pointer', fontWeight: 700, fontSize: 16, color: C.dark, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>−</button>
                        <span style={{ fontWeight: 700, fontSize: 14, minWidth: 20, textAlign: 'center' }}>{item.quantity}</span>
                        <button disabled={checkoutLoading || item.quantity >= item.stock} onClick={() => changeQty(idx, +1)}
                          style={{ width: 28, height: 28, borderRadius: 8, border: `1px solid ${C.border}`, background: '#fff', cursor: 'pointer', fontWeight: 700, fontSize: 16, color: C.dark, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>+</button>
                      </div>

                      {/* Subtotal */}
                      <div style={{ fontWeight: 800, fontSize: 14, color: C.dark, minWidth: 56, textAlign: 'right' }}>
                        ₹{linePaise(item) / 100}
                      </div>

                      {/* Remove */}
                      <button disabled={checkoutLoading} onClick={() => removeItem(idx)}
                        style={{ background: 'transparent', border: 'none', cursor: 'pointer', color: C.muted, fontSize: 18, padding: 4, lineHeight: 1, flexShrink: 0 }}>✕</button>
                    </div>
                  ))}
                </div>

                {/* Right — Checkout Panel */}
                <div style={{ background: C.cardBg, borderRadius: 16, border: `1px solid ${C.border}`, padding: 24, position: 'sticky', top: 76 }}>
                  <div style={{ fontWeight: 800, fontSize: 17, color: C.dark, marginBottom: 20 }}>Complete Your Order</div>

                  {checkoutError && (
                    <div role="alert" style={{ background: '#FFEBEE', color: '#B71C1C', borderRadius: 8, padding: '10px 14px', marginBottom: 16, fontSize: 13, fontWeight: 500 }}>
                      ⚠️ {checkoutError}
                    </div>
                  )}

                  <form onSubmit={handlePlaceOrder} style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>

                    {/* Fulfillment toggle */}
                    <div>
                      <label style={labelStyle}>Fulfillment Method</label>
                      <div style={{ display: 'flex', gap: 8 }}>
                        <button type="button" onClick={() => { setCheckoutError(''); setFulfillMethod('delivery'); }} style={pillToggleStyle(fulfillMethod === 'delivery')}>🚚 Delivery</button>
                        <button type="button" onClick={() => { setCheckoutError(''); setFulfillMethod('pickup'); }}   style={pillToggleStyle(fulfillMethod === 'pickup')}>🏪 Pickup</button>
                      </div>
                    </div>

                    {/* Date picker */}
                    <div>
                      <label style={labelStyle}>{fulfillMethod === 'delivery' ? 'Delivery' : 'Pickup'} Date *</label>
                      <input
                        type="date"
                        min={bakeryCalendar.format(new Date())}
                        value={deliveryDate}
                        onChange={e => { setDeliveryDate(e.target.value); setTimeSlot(''); }}
                        required
                        style={inputStyle}
                      />
                    </div>

                    {/* Time slot */}
                    <div>
                      <label style={labelStyle}>Time Slot (IST) *</label>
                      <select
                        value={timeSlot}
                        onChange={e => setTimeSlot(e.target.value)}
                        required
                        style={{ ...inputStyle, cursor: 'pointer' }}
                      >
                        <option value="">Select a time slot</option>
                        {TIME_SLOTS.map(slot => (
                          <option key={slot.value} value={slot.value} disabled={!available(slot)}>{slot.label}</option>
                        ))}
                      </select>
                      {deliveryDate && !TIME_SLOTS.some(available) && (
                        <div role="status" style={{ color: C.dark, fontSize: 13, marginTop: 6 }}>
                          Choose a later date. No slots remain for this order on that day.
                        </div>
                      )}
                    </div>

                    {/* Customizations */}
                    <div style={{ borderTop: `1px solid ${C.border}`, paddingTop: 14 }}>
                      <div style={sectionLabelStyle}>🎀 Customizations</div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                        <div>
                          <label style={labelStyle}>Cake Message</label>
                          <input
                            type="text"
                            maxLength={50}
                            value={cakeMessage}
                            onChange={e => setCakeMessage(e.target.value)}
                            placeholder="e.g. Happy Birthday Priya!"
                            style={inputStyle}
                          />
                          <div style={{ fontSize: 11, color: C.muted, marginTop: 3, textAlign: 'right' }}>{cakeMessage.length}/50</div>
                        </div>
                        <div>
                          <label style={labelStyle}>Greeting Card Note</label>
                          <textarea
                            maxLength={200}
                            rows={2}
                            value={greetingNote}
                            onChange={e => setGreetingNote(e.target.value)}
                            placeholder="A personal message for the card…"
                            style={{ ...inputStyle, resize: 'vertical', fontFamily: 'inherit' }}
                          />
                          <div style={{ fontSize: 11, color: C.muted, marginTop: 3, textAlign: 'right' }}>{greetingNote.length}/200</div>
                        </div>
                        <div>
                          <label style={labelStyle}>Dietary Note</label>
                          <input
                            type="text"
                            value={dietaryNote}
                            onChange={e => setDietaryNote(e.target.value)}
                            placeholder="e.g. No nuts, no eggs"
                            style={inputStyle}
                          />
                        </div>
                      </div>
                    </div>

                    {/* Delivery address */}
                    {fulfillMethod === 'delivery' && (
                      <div style={{ borderTop: `1px solid ${C.border}`, paddingTop: 14 }}>
                        <div style={sectionLabelStyle}>📍 Delivery Address</div>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                          <div>
                            <label style={labelStyle}>Recipient Name *</label>
                            <input type="text" value={recipientName} onChange={e => setRecipientName(e.target.value)} placeholder="Full name" required style={inputStyle} />
                          </div>
                          <div>
                            <label style={labelStyle}>Recipient Phone *</label>
                            <input type="tel" value={recipientPhone} onChange={e => setRecipientPhone(e.target.value)} placeholder="10-digit mobile" required style={inputStyle} />
                          </div>
                          <div>
                            <label style={labelStyle}>Street *</label>
                            <input type="text" value={street} onChange={e => setStreet(e.target.value)} placeholder="House no., street, locality" required style={inputStyle} />
                          </div>
                          <div style={{ display: 'flex', gap: 10 }}>
                            <div style={{ flex: 1 }}>
                              <label style={labelStyle}>City *</label>
                              <input type="text" value={city} onChange={e => setCity(e.target.value)} placeholder="City" required style={inputStyle} />
                            </div>
                            <div style={{ flex: 1 }}>
                              <label htmlFor="delivery-pin" style={labelStyle}>PIN code *</label>
                              <input id="delivery-pin" type="text" value={pincode} onChange={e => {
                                setCheckoutError(''); setPincode(e.target.value);
                              }} placeholder="6-digit" autoComplete="postal-code" inputMode="numeric" required style={inputStyle} />
                            </div>
                          </div>
                        </div>
                      </div>
                    )}

                    {delivery && <div role="status" style={{ color: retry ? '#962B15' : C.dark, fontSize: 14,
                      borderLeft: '3px solid ' + C.gold, paddingLeft: 10 }}>
                      {message}
                      {retry && <button type="button" onClick={refresh} style={{ ...historyButton(false), marginLeft: 8 }}>
                        Check again
                      </button>}
                    </div>}

                    {/* Order summary */}
                    <div style={{ background: C.canvas, borderRadius: 10, padding: 16, borderTop: `1px solid ${C.border}`, paddingTop: 14 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, color: C.muted, marginBottom: 6 }}>
                        <span>Items Subtotal</span><span>₹{itemsTotal}</span>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, color: C.muted, marginBottom: 10 }}>
                        <span>Delivery Fee</span>
                        <span>{awaitingFee ? '—' : feePaise === 0 ? 'Free' : `₹${feePaise / 100}`}</span>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 800, fontSize: 18, color: C.cta, borderTop: `1px solid ${C.border}`, paddingTop: 10 }}>
                        <span>Total</span><span>{awaitingFee ? '—' : `₹${grandTotal}`}</span>
                      </div>
                    </div>

                    {/* Payment method selector */}
                    <div>
                      <label style={labelStyle}>Payment</label>
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          onClick={() => setPaymentMethod('cod')}
                          style={pillToggleStyle(paymentMethod === 'cod')}
                        >💵 Cash on Delivery (COD)</button>
                        {onlinePayments ? <button
                          type="button"
                          onClick={() => setPaymentMethod('online_upi')}
                          style={pillToggleStyle(paymentMethod === 'online_upi')}
                        >📱 Pay Online (UPI / QR / Cards)</button> : (
                          <span style={{ color: C.dark, fontSize: 13 }}>
                            Online payments are unavailable. Pay in cash at pickup or delivery.
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Submit */}
                    <button
                      type="submit"
                      disabled={checkoutLoading || awaitingFee}
                      style={{
                        background: checkoutLoading || awaitingFee ? '#D0C8C0' : C.cta,
                        color: '#fff', border: 'none', borderRadius: 12,
                        padding: '13px 0', fontWeight: 800, fontSize: 15,
                        cursor: checkoutLoading || awaitingFee ? 'not-allowed' : 'pointer',
                        width: '100%', letterSpacing: 0.3,
                        transition: 'background 0.15s',
                      }}
                    >
                      {checkoutLoading
                        ? 'Processing…'
                        : awaitingFee ? 'Check delivery to continue'
                        : onlinePayments && paymentMethod === 'online_upi'
                          ? `Pay Online · ₹${grandTotal}`
                          : `Place Order · ₹${grandTotal}`}
                    </button>
                  </form>
                </div>
              </div>
            )}
          </div>
        )}

        {/* ══ MY ORDERS TAB ══ */}
        {activeTab === 'orders' && (
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap', marginBottom: 20 }}>
              <h2 style={{ color: C.dark, fontWeight: 800, fontSize: 22, margin: 0 }}>📋 My Orders</h2>
              {!ordLoading && !ordError && (
                <button type="button" disabled={!!payingId} style={historyButton(!!payingId)}
                  onClick={() => setOrderRetry(n => n + 1)}>Refresh orders</button>
              )}
            </div>

            {orderPages > 1 && (
              <nav aria-label="Order history pages" style={{ display: 'flex', alignItems: 'center',
                gap: 12, flexWrap: 'wrap', marginBottom: 20, color: C.dark }}>
                <button type="button" disabled={ordLoading || !!payingId || orderPage === 1}
                  style={historyButton(ordLoading || orderPage === 1)}
                  onClick={() => setOrderPage(orderPage - 1)}>Previous</button>
                <span aria-live="polite">Page {orderPage} of {orderPages}</span>
                <button type="button" disabled={ordLoading || !!payingId || orderPage === orderPages}
                  style={historyButton(ordLoading || orderPage === orderPages)}
                  onClick={() => setOrderPage(orderPage + 1)}>Next</button>
              </nav>
            )}

            {ordLoading && (
              <div role="status" style={{ textAlign: 'center', padding: 60, color: C.muted, fontSize: 16 }}>Loading your orders…</div>
            )}

            {!ordLoading && ordError && (
              <div role="alert" style={{ color: C.dark, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                {ordError}
                <button type="button" style={historyButton(false)} onClick={() => setOrderRetry(n => n + 1)}>Retry</button>
              </div>
            )}

            {!ordLoading && !ordError && orders.length === 0 && (
              <div style={{ textAlign: 'center', padding: 80, color: C.muted }}>
                <div style={{ fontSize: 56, marginBottom: 14 }}>📋</div>
                <div style={{ fontSize: 16, fontWeight: 600, marginBottom: 8 }}>No orders yet</div>
                <div style={{ fontSize: 13, marginBottom: 20 }}>Place your first order and it will appear here!</div>
                <button
                  onClick={() => setActiveTab('cakes')}
                  style={{ background: C.cta, color: '#fff', border: 'none', borderRadius: 10, padding: '10px 28px', fontWeight: 700, fontSize: 14, cursor: 'pointer' }}
                >
                  🍰 Start Shopping
                </button>
              </div>
            )}

            {!ordLoading && !ordError && orders.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
                {orders.map(ord => {
                  const meta   = STATUS_META[ord.orderStatus] || { label: ord.orderStatus, bg: '#F5F5F5', color: '#555' };
                  const canCancel = ord.orderStatus === 'placed' || ord.orderStatus === 'confirmed';
                  const slot   = TIME_SLOTS.find(s => s.value === ord.fulfillment?.timeSlot)?.label || ord.fulfillment?.timeSlot || '—';
                  return (
                    <div key={ord._id} style={{ background: C.cardBg, borderRadius: 16, border: `1px solid ${C.border}`, overflow: 'hidden', boxShadow: '0 1px 6px rgba(43,30,22,0.06)' }}>

                      {/* Header */}
                      <div style={{ background: C.cream, padding: '14px 20px', display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center', borderBottom: `1px solid ${C.border}` }}>
                        <div style={{ fontWeight: 800, fontSize: 14, color: C.dark }}>Order {fmtOrderId(ord._id)}</div>
                        <div style={{ fontSize: 13, color: C.muted }}>{fmtDate(ord.createdAt)}</div>

                        {/* Status badge */}
                        <span style={{
                          background: meta.bg, color: meta.color,
                          fontSize: 12, fontWeight: 700, padding: '4px 12px', borderRadius: 999,
                        }}>{meta.label}</span>

                        <div style={{ marginLeft: 'auto', fontWeight: 800, fontSize: 16, color: C.cta }}>
                          ₹{ord.pricing?.totalAmount ?? '—'}
                        </div>
                      </div>

                      {/* Body */}
                      <div style={{ padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: 12 }}>

                        {/* Item chips */}
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                          {ord.items?.map((item, i) => (
                            <span key={i} style={{
                              background: C.canvas, border: `1px solid ${C.border}`,
                              borderRadius: 8, padding: '5px 10px', fontSize: 12, color: C.darkAlt, fontWeight: 500,
                            }}>
                              {item.title} — {item.variantLabel} × {item.quantity}
                            </span>
                          ))}
                        </div>

                        {/* Fulfillment row */}
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, fontSize: 13, color: C.muted }}>
                          <span>📅 {fmtDate(ord.fulfillment?.deliveryDate)}</span>
                          <span>🕐 {slot}</span>
                          <span>{ord.fulfillment?.method === 'delivery' ? '🚚 Delivery' : '🏪 Pickup'}</span>
                          {ord.fulfillment?.method === 'delivery' && ord.fulfillment?.shippingAddress?.city && (
                            <span>📍 {ord.fulfillment.shippingAddress.city}</span>
                          )}
                        </div>

                        {/* Customizations highlights */}
                        {(ord.customizations?.cakeMessage || ord.customizations?.greetingCardMessage || ord.customizations?.dietaryNote) && (
                          <div style={{ fontSize: 12, color: C.muted, display: 'flex', gap: 14, flexWrap: 'wrap' }}>
                            {ord.customizations.cakeMessage && <span>🎂 "{ord.customizations.cakeMessage}"</span>}
                            {ord.customizations.greetingCardMessage && <span>💌 {ord.customizations.greetingCardMessage}</span>}
                            {ord.customizations.dietaryNote && <span>🥗 {ord.customizations.dietaryNote}</span>}
                          </div>
                        )}

                        {canPay(ord) && !onlinePayments && (
                          <p style={{ color: C.dark, fontSize: 13, margin: 0 }}>
                            Payment pending. Online payments are unavailable. If you were charged, contact the store.
                          </p>
                        )}
                        {canPay(ord) && onlinePayments && (
                          <div>
                            {paymentError?.id === ord._id && (
                              <p role="alert" style={{ color: C.dark, margin: '0 0 10px' }}>{paymentError.message}</p>
                            )}
                            {!checkout.needsVerification(ord._id) && (
                              <p style={{ color: C.dark, fontSize: 13, margin: '0 0 10px' }}>
                                Payment pending. If you were charged, contact the store before trying again.
                              </p>
                            )}
                            <button type="button" disabled={!!payingId} onClick={() => payOrder(ord)}
                              style={{ ...historyButton(!!payingId), background: C.cta, color: '#fff' }}>
                              {payingId === ord._id ? 'Processing…'
                                : checkout.needsVerification(ord._id) ? 'Retry verification' : 'Retry payment'}
                            </button>
                          </div>
                        )}
                        {ord.payment?.status === 'paid' && (
                          <span style={{ color: C.dark, fontWeight: 600, fontSize: 13 }}>
                            Paid{ord.payment.refundedPaise > 0 && ` · ₹${(ord.payment.refundedPaise / 100).toFixed(2)} refunded`}
                            {ord.orderStatus === 'cancelled' && ord.payment.method !== 'cod' && ' · Refund due'}
                          </span>
                        )}
                        {ord.payment?.status === 'refunded' && (
                          <span style={{ color: C.dark, fontWeight: 600, fontSize: 13 }}>Refunded</span>
                        )}

                        {/* Cancel */}
                        {canCancel && (
                          <div>
                            <button
                              disabled={!!payingId}
                              onClick={() => setCancelId(ord._id)}
                              style={{
                                background: 'transparent', color: '#B71C1C',
                                border: '1.5px solid #EF9A9A', borderRadius: 8,
                                padding: '7px 16px', fontSize: 13, fontWeight: 600,
                                cursor: 'pointer',
                              }}
                            >Cancel Order</button>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
