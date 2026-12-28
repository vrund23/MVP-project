'use strict';

const { isObject, textFields, parseDeliveryDate } = require("../serialization");
const { HOUR, slotHours, bakeryMidnight, validPhone } = require("../validation");
const { toPaise } = require("../money");
const Order = require("../models/Order");
const Product = require("../models/Product");
const User = require("../models/User");
const ServiceError = require("./ServiceError");
const notifications = require("./notificationService");

const addressFields = ["recipientName", "recipientPhone", "street", "city", "pincode"];
const orderStatuses = Order.schema.path("orderStatus").enumValues;
const paymentMethods = Order.schema.path("payment.method").enumValues;
const paymentStatuses = Order.schema.path("payment.status").enumValues;

function readCheckout(input) {
  const { items, customizations = {}, fulfillment, paymentMethod = "cod" } = input;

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

  if (!isObject(fulfillment)) throw new ServiceError(400, "Provide fulfillment details.");
  const { method = "delivery", timeSlot, shippingAddress = {} } = fulfillment;
  if (!["delivery", "pickup"].includes(method) ||
      typeof timeSlot !== "string" || !Object.hasOwn(slotHours, timeSlot) ||
      !paymentMethods.includes(paymentMethod)) {
    throw new ServiceError(400, "Choose a valid fulfillment method, time slot and payment method.");
  }
  if (!textFields(customizations, ["cakeMessage", "greetingCardMessage", "dietaryNote"]) ||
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
    items, customizations, paymentMethod,
    fulfillment: { method, timeSlot, shippingAddress: address, deliveryDate: requestedDate },
  };
}

async function priceCart(items, fulfillment, paymentMethod) {
  const { method, timeSlot, deliveryDate } = fulfillment;
  const slotStart = bakeryMidnight(deliveryDate) + slotHours[timeSlot] * HOUR;
  let itemsPaise = 0;
  let maxLeadTimeHours = 0;
  const validatedSnapshots = [];
  const products = new Map();

  // Use one catalog snapshot per product, even when several variants are ordered.
  for (const item of items) {
    const id = item.productId.toLowerCase();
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
      (v) => v.variantId === item.variantId.trim(),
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

  if (slotStart < Date.now() + maxLeadTimeHours * HOUR) {
    throw new ServiceError(400, maxLeadTimeHours
      ? `Choose a later slot. Preparation requires ${maxLeadTimeHours} hour(s) before the slot starts.`
      : "That slot has already started. Please choose a later one.");
  }

  const deliveryFee = method === "pickup" ? 0 : 50;
  const totalPaise = itemsPaise + deliveryFee * 100;
  if (!Number.isSafeInteger(totalPaise) || toPaise(totalPaise / 100) !== totalPaise ||
      (paymentMethod !== "cod" && totalPaise === 0)) {
    throw new ServiceError(400, "Order total is invalid for the selected payment method.");
  }
  return {
    products,
    snapshots: validatedSnapshots,
    pricing: { itemsTotal: itemsPaise / 100, deliveryFee, totalAmount: totalPaise / 100 },
  };
}

async function createOrder(customer, input) {
  const { items, customizations, fulfillment, paymentMethod } = readCheckout(input);
  const { products, snapshots, pricing } = await priceCart(items, fulfillment, paymentMethod);
  const order = new Order({
    customer: customer.id,
    items: snapshots,
    customizations,
    fulfillment,
    pricing,
    payment: { method: paymentMethod, status: "pending" },
    orderStatus: "placed",
  });
  await order.validate();

  // Match the priced snapshot at reservation time, including same-price size edits.
  // A conflict on any line rolls back the entire cart.
  await Order.db.transaction(async session => {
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
    await order.save({ session });
  });

  if (paymentMethod === "cod") notifications.dispatchOrderConfirmationAlerts(customer.email, order);
  return order;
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
  const updated = await Order.findOneAndUpdate(
    {
      _id: order._id, customer: order.customer, orderStatus: order.orderStatus,
      "payment.status": order.payment.status, "payment.method": order.payment.method,
    },
    { $set: changes },
    { returnDocument: "after", runValidators: true },
  );
  if (!updated) {
    throw new ServiceError(409, "Order changed. Please refresh.");
  }

  if (orderStatus) notifications.dispatchStatusUpdate(customer?.email, updated);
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
    return cancelled;
  });
  if (!updated) {
    throw new ServiceError(409, "Order changed. Please refresh.");
  }

  notifications.dispatchCancellation(customer?.email, updated);
  return actor.role === "owner" ? { ...updated.toObject(), customer } : updated;
}

module.exports = { createOrder, updateOrderStatus, cancelOrder };