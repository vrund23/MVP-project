'use strict';

const { createHash } = require("node:crypto");
const { isObject, textFields, parseDeliveryDate } = require("../serialization");
const { HOUR, slotHours, bakeryMidnight, validPhone } = require("../validation");
const { toPaise } = require("../money");
const Order = require("../models/Order");
const Product = require("../models/Product");
const User = require("../models/User");
const ServiceError = require("./ServiceError");
const delivery = require("./deliveryService");
const notifications = require("./notificationService");
const razorpay = require("../config/razorpay");
const { checkout: onlineCheckout } = require("./reliability");

const noteFields = ["cakeMessage", "greetingCardMessage", "dietaryNote"];
const addressFields = ["recipientName", "recipientPhone", "street", "city", "pincode"];
const orderStatuses = Order.schema.path("orderStatus").enumValues;
const paymentMethods = Order.schema.path("payment.method").enumValues;
const paymentStatuses = Order.schema.path("payment.status").enumValues;

function readItems(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new ServiceError(400, "Your cart is empty. Please add items to checkout.");
  }

  const lines = new Set();
  for (const item of items) {
    if (!isObject(item) || typeof item.productId !== "string" ||
        !/^[a-f0-9]{24}$/i.test(item.productId) ||
        typeof item.variantId !== "string" || !item.variantId.trim() ||
        !Number.isSafeInteger(item.quantity) || item.quantity <= 0) {
      throw new ServiceError(400, "Each item needs a product ID, variant ID and positive whole quantity.");
    }
    const key = item.productId.toLowerCase() + ":" + item.variantId.trim();
    if (lines.has(key)) throw new ServiceError(400, "Combine duplicate variants into one cart item.");
    lines.add(key);
  }

  return items.map(item => ({
    productId: item.productId.toLowerCase(), variantId: item.variantId.trim(), quantity: item.quantity,
  }));
}

function readCheckout(input) {
  const { items, customizations = {}, fulfillment, paymentMethod = "cod" } = input;
  if (!isObject(fulfillment)) throw new ServiceError(400, "Provide fulfillment details.");
  const { method = "delivery", timeSlot, shippingAddress = {} } = fulfillment;
  if (!["delivery", "pickup"].includes(method) ||
      typeof timeSlot !== "string" || !Object.hasOwn(slotHours, timeSlot) ||
      !paymentMethods.includes(paymentMethod)) {
    throw new ServiceError(400, "Choose a valid fulfillment method, time slot and payment method.");
  }
  if (!textFields(customizations, noteFields) ||
      !textFields(shippingAddress, addressFields)) {
    throw new ServiceError(400, "Notes and address fields must be text.");
  }

  const address = {};
  if (method === "delivery") {
    for (const field of addressFields) {
      const value = shippingAddress[field]?.trim();
      if (!value) throw new ServiceError(400, "Complete all delivery address fields.");
      address[field] = value;
    }
    if (!validPhone(address.recipientPhone) || !/^\d{6}$/.test(address.pincode)) {
      throw new ServiceError(400, "Provide a 10-digit mobile number and a six-digit PIN code.");
    }
  }
  const requestedDate = parseDeliveryDate(fulfillment.deliveryDate);
  if (!requestedDate) {
    throw new ServiceError(400, "Provide a valid delivery date or an ISO timestamp with a time zone.");
  }
  return {
    items: readItems(items),
    customizations: Object.fromEntries(noteFields.map(key => [key, customizations[key]?.trim() || ""])),
    paymentMethod,
    fulfillment: { method, timeSlot, shippingAddress: address, deliveryDate: requestedDate },
  };
}

async function priceItems(items) {
  let itemsPaise = 0;
  let maxLeadTimeHours = 0;
  const validatedSnapshots = [];
  const products = new Map();

  // Use one catalog snapshot per product, even when several variants are ordered.
  for (const item of items) {
    const id = item.productId;
    if (!products.has(id)) products.set(id, await Product.findById(id));
    const liveProduct = products.get(id);
    if (!liveProduct?.isAvailable) {
      throw new ServiceError(404, `Product not found: ${item.productId}`);
    }

    const lead = liveProduct.leadTimeHours ?? 0;
    if (!Number.isFinite(lead) || lead < 0) throw new ServiceError(400, "Product lead time is invalid.");
    maxLeadTimeHours = Math.max(maxLeadTimeHours, lead);

    // Locate specific variant
    const variant = liveProduct.variants.find(
      (v) => v.variantId === item.variantId,
    );

    if (!variant) {
      throw new ServiceError(404, `Variant '${item.variantId}' does not exist for product '${liveProduct.title}'.`);
    }

    if (!Number.isSafeInteger(variant.stock) || variant.stock < item.quantity) {
      throw new ServiceError(400, `Insufficient inventory for ${liveProduct.title} (${variant.label}). In stock: ${variant.stock}`);
    }

    const unitPaise = toPaise(variant.price);
    if (unitPaise === null) throw new ServiceError(400, "Product price is invalid.");
    itemsPaise += unitPaise * item.quantity;

    validatedSnapshots.push({
      product: liveProduct._id,
      title: liveProduct.title,
      variantId: variant.variantId,
      variantLabel: variant.label,
      weight: variant.weight || "",
      price: variant.price,
      quantity: item.quantity,
      imageUrl: variant.imageUrl || "",
    });
  }

  if (!Number.isSafeInteger(itemsPaise) || toPaise(itemsPaise / 100) !== itemsPaise) {
    throw new ServiceError(400, "Order total is invalid.");
  }
  return { products, snapshots: validatedSnapshots, maxLeadTimeHours, itemsPaise };
}

async function quoteDelivery({ pincode, items }) {
  if (!delivery.validPin(pincode)) throw new ServiceError(400, "Enter a valid six-digit Indian PIN code.");
  const { itemsPaise } = await priceItems(readItems(items));
  return delivery.quote(pincode, itemsPaise);
}

function leadTimeCheck({ timeSlot, deliveryDate }, maxLeadTimeHours) {
  const slotStart = bakeryMidnight(deliveryDate) + slotHours[timeSlot] * HOUR;
  return () => {
    if (slotStart < Date.now() + maxLeadTimeHours * HOUR) {
      throw new ServiceError(400, maxLeadTimeHours
        ? `Choose a later slot. Preparation requires ${maxLeadTimeHours} hour(s) before the slot starts.`
        : "That slot has already started. Please choose a later one.");
    }
  };
}

function pricingFor(itemsPaise, feePaise, paymentMethod) {
  const totalPaise = itemsPaise + feePaise;
  if (!Number.isSafeInteger(totalPaise) || toPaise(totalPaise / 100) !== totalPaise ||
      (paymentMethod !== "cod" && totalPaise === 0)) {
    throw new ServiceError(400, "Order total is invalid for the selected payment method.");
  }
  return { itemsTotal: itemsPaise / 100, deliveryFee: feePaise / 100, totalAmount: totalPaise / 100 };
}

async function createOrder(customer, input, checkoutKey) {
  if (checkoutKey !== undefined && (typeof checkoutKey !== "string" ||
      !/^[A-Za-z0-9._:-]{16,128}$/.test(checkoutKey))) {
    throw new ServiceError(400, "Invalid Idempotency-Key.");
  }
  const checkout = readCheckout(input);
  const expected = checkout.fulfillment.method === "pickup" ? input.expectedItemsPaise : input.deliveryQuote;
  if (!checkoutKey) return placeOrder(customer, checkout, expected);

  // Only normalized customer choices identify the request. A price, stock or
  // availability change after commit must not prevent retrieving that order.
  const lines = checkout.items.map(item => JSON.stringify(item)).sort();
  const checkoutFingerprint = createHash("sha256")
    .update(JSON.stringify({ ...checkout, items: lines })).digest("hex");

  async function replay() {
    const saved = await Order.findOne({ customer: customer.id, checkoutKey })
      .select("+checkoutFingerprint").lean();
    if (!saved) return null;
    if (saved.checkoutFingerprint !== checkoutFingerprint) {
      throw new ServiceError(409, "This checkout key belongs to a different order. Check My Orders.");
    }
    delete saved.checkoutFingerprint;
    return { order: saved, replayed: true };
  }

  const existing = await replay();
  if (existing) return existing;
  try {
    return await placeOrder(customer, checkout, expected, { checkoutKey, checkoutFingerprint });
  } catch (error) {
    // A concurrent winner may have taken the last unit before this request
    // reaches the unique index. Read outside the aborted transaction.
    if (error.code === 11000 || error instanceof ServiceError) {
      const winner = await replay();
      if (winner) return winner;
    }
    throw error;
  }
}

async function placeOrder(customer, checkout, expected, identity) {
  const { items, customizations, fulfillment, paymentMethod } = checkout;
  // A committed checkout can still be replayed while the gateway is disabled.
  if (paymentMethod !== "cod" && !razorpay) {
    throw new ServiceError(503, "Online payment is unavailable. Choose cash on delivery.");
  }
  if (paymentMethod !== "cod") onlineCheckout.check();
  const { products, snapshots, itemsPaise, maxLeadTimeHours } = await priceItems(items);
  const checkLeadTime = leadTimeCheck(fulfillment, maxLeadTimeHours);
  checkLeadTime();
  const pickup = fulfillment.method === "pickup";
  // Older pickup clients omit this field. Replays above always return the original receipt.
  if (pickup && expected !== undefined) {
    if (!Number.isSafeInteger(expected) || expected < 0) {
      throw new ServiceError(400, "Provide a valid pickup subtotal in paise.");
    }
    if (expected !== itemsPaise) {
      throw new ServiceError(409, "Item prices changed. Refresh the catalog and rebuild your cart before ordering.");
    }
  }
  const pickupPricing = pickup ? pricingFor(itemsPaise, 0, paymentMethod) : null;

  // Quote amounts are a shopper's expectation, never the source of a charge.
  // Read the current zone inside each transaction attempt, before reserving stock.
  const order = await Order.db.transaction(async session => {
    let pricing = pickupPricing;
    if (!pickup) {
      const rate = await delivery.quote(fulfillment.shippingAddress.pincode, itemsPaise, session);
      if (!isObject(expected) || expected.feePaise !== rate.feePaise || expected.itemsPaise !== itemsPaise) {
        throw new ServiceError(409, "Review the current item prices and delivery fee before placing your order.");
      }
      pricing = pricingFor(itemsPaise, rate.feePaise, paymentMethod);
    }
    const order = new Order({
      ...identity, customer: customer.id, items: snapshots, customizations, fulfillment, pricing,
      payment: { method: paymentMethod, status: "pending" }, orderStatus: "placed",
    });
    await order.validate();

    // Any changed product or stock conflict rolls back the entire cart.
    for (const item of snapshots) {
      const lead = products.get(String(item.product)).leadTimeHours ?? 0;
      const result = await Product.updateOne(
        {
          _id: item.product,
          title: item.title,
          isAvailable: true,
          leadTimeHours: lead === 0 ? { $in: [0, null] } : lead,
          variants: { $elemMatch: {
            variantId: item.variantId, label: item.variantLabel,
            weight: item.weight, imageUrl: item.imageUrl,
            price: item.price, stock: { $gte: item.quantity },
          } },
        },
        { $inc: { "variants.$.stock": -item.quantity } },
        { session },
      );
      if (result.modifiedCount !== 1) {
        throw new ServiceError(409, "Catalog or stock changed. Review your cart and retry.");
      }
    }
    // Recheck after waiting for stock writes, including transaction retries.
    checkLeadTime();
    await order.save({ session });
    if (paymentMethod === "cod") await notifications.dispatchOrderConfirmationAlerts(session, order);
    else await notifications.dispatchPendingPayment(session, order);
    return order;
  });

  return { order, replayed: false };
}

// Fetch the owner's response fields before writing. A second order read after
// commit could fail or pick up a later transition and send the wrong email.
function buyerDetails(customerId) {
  return User.findById(customerId, "name email phone").lean();
}

async function updateOrderStatus(id, actor, { orderStatus, paymentStatus }) {
  if (actor.role !== "owner") throw new ServiceError(403, "Permission denied.");
  if ((orderStatus === undefined && paymentStatus === undefined) ||
      (orderStatus !== undefined && !orderStatuses.includes(orderStatus)) ||
      (paymentStatus !== undefined && !paymentStatuses.includes(paymentStatus))) {
    throw new ServiceError(400, "Provide a valid order or payment status.");
  }
  const order = await Order.findById(id);
  if (!order) {
    throw new ServiceError(404, "Order not found.");
  }

  if (paymentStatus && order.payment.method !== "cod") {
    throw new ServiceError(403, "Online payments require gateway verification.");
  }
  const nextStatus = {
    placed: "confirmed",
    confirmed: "in_kitchen",
    in_kitchen: order.fulfillment.method === "pickup" ? "ready_for_pickup" : "out_for_delivery",
    ready_for_pickup: "delivered",
    out_for_delivery: "delivered",
  };
  if (orderStatus && orderStatus !== nextStatus[order.orderStatus]) {
    throw new ServiceError(400, "Invalid order transition. Use the cancellation action to cancel.");
  }
  if (orderStatus && order.payment.method !== "cod" && order.payment.status !== "paid") {
    throw new ServiceError(409, "Waiting for online payment verification.");
  }
  const changes = {};
  if (orderStatus) changes.orderStatus = orderStatus;
  if (paymentStatus) changes["payment.status"] = paymentStatus;

  const customer = await buyerDetails(order.customer);
  const updated = await Order.db.transaction(async session => {
    const changed = await Order.findOneAndUpdate(
      {
        _id: order._id, customer: order.customer, orderStatus: order.orderStatus,
        "payment.status": order.payment.status, "payment.method": order.payment.method,
      },
      { $set: changes },
      { session, returnDocument: "after", runValidators: true },
    );
    if (changed && orderStatus) await notifications.dispatchStatusUpdate(session, changed);
    return changed;
  });
  if (!updated) {
    throw new ServiceError(409, "Order changed. Please refresh.");
  }

  return { ...updated.toObject(), customer };
}

async function cancelOrder(id, actor, reason) {
  if (reason !== undefined && typeof reason !== "string") {
    throw new ServiceError(400, "Cancellation reason must be text.");
  }
  const order = await Order.findById(id);

  if (!order) {
    throw new ServiceError(404, "Order not found.");
  }

  if (
    actor.role !== "owner" &&
    order.customer.toString() !== actor.id
  ) {
    throw new ServiceError(403, "Unauthorized to cancel this order.");
  }

  if (!["placed", "confirmed"].includes(order.orderStatus)) {
    throw new ServiceError(400, "Only placed or confirmed orders can be cancelled.");
  }

  const customer = actor.role === "owner" ? await buyerDetails(order.customer) : actor;
  // Claim the current state and restore all items in one transaction. A competing
  // cancellation or kitchen update must not restore any additional stock.
  const updated = await Order.db.transaction(async (session) => {
    const cancelled = await Order.findOneAndUpdate(
      { _id: order._id, customer: order.customer, orderStatus: order.orderStatus },
      { $set: { orderStatus: "cancelled", cancellationReason: reason || "Cancelled by user/owner" } },
      { session, returnDocument: "after", runValidators: true },
    );
    if (!cancelled) return null;
    for (const item of cancelled.items) {
      const result = await Product.updateOne(
        { _id: item.product, "variants.variantId": item.variantId },
        { $inc: { "variants.$.stock": item.quantity } },
        { session },
      );
      if (result.modifiedCount !== 1) throw new Error("Unable to restore inventory");
    }
    await notifications.dispatchCancellation(session, cancelled);
    return cancelled;
  });
  if (!updated) {
    throw new ServiceError(409, "Order changed. Please refresh.");
  }

  return actor.role === "owner" ? { ...updated.toObject(), customer } : updated;
}

module.exports = { quoteDelivery, createOrder, updateOrderStatus, cancelOrder };
