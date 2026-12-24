const {
  sendStatusUpdateEmail,
  sendCancellationEmail,
} = require("../services/emailService");
const { isObject, textFields, parseDeliveryDate } = require("../serialization");
const { HOUR, DAY, slotHours, bakeryMidnight, validPhone } = require("../validation");
const { toPaise } = require("../money");
const Order = require("../models/Order");
const Product = require("../models/Product");
const {
  dispatchOrderConfirmationAlerts,
} = require("../services/notificationService");

const addressFields = ["recipientName", "recipientPhone", "street", "city", "pincode"];
const orderStatuses = Order.schema.path("orderStatus").enumValues;
const paymentMethods = Order.schema.path("payment.method").enumValues;
const paymentStatuses = Order.schema.path("payment.status").enumValues;
class InventoryChanged extends Error {}

function badRequest(res, message) {
  return res.status(400).json({ success: false, message });
}

// @desc    Checkout: Validate cart, check lead time, deduct stock, create order
// @route   POST /api/orders
// @access  Private (Customer & Owner)
exports.createOrder = async (req, res) => {
  const { items, customizations = {}, fulfillment, paymentMethod = "cod" } = req.body;

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({
      success: false,
      message: "Your cart is empty. Please add items to checkout.",
    });
  }

  const lines = new Set();
  for (const item of items) {
    if (!isObject(item) || typeof item.productId !== "string" ||
        !/^[a-f0-9]{24}$/i.test(item.productId) ||
        typeof item.variantId !== "string" || !item.variantId.trim() ||
        !Number.isSafeInteger(item.quantity) || item.quantity <= 0) {
      return badRequest(res, "Each item needs a product ID, variant ID and positive whole quantity.");
    }
    const key = item.productId.toLowerCase() + ":" + item.variantId.trim();
    if (lines.has(key)) return badRequest(res, "Combine duplicate variants into one cart item.");
    lines.add(key);
  }

  if (!isObject(fulfillment)) return badRequest(res, "Provide fulfillment details.");
  const { method = "delivery", timeSlot, shippingAddress = {} } = fulfillment;
  if (!["delivery", "pickup"].includes(method) ||
      typeof timeSlot !== "string" || !Object.hasOwn(slotHours, timeSlot) ||
      !paymentMethods.includes(paymentMethod)) {
    return badRequest(res, "Choose a valid fulfillment method, time slot and payment method.");
  }
  if (!textFields(customizations, ["cakeMessage", "greetingCardMessage", "dietaryNote"]) ||
      !textFields(shippingAddress, addressFields)) {
    return badRequest(res, "Notes and address fields must be text.");
  }

  const address = {};
  if (method === "delivery") {
    for (const field of addressFields) {
      const value = shippingAddress[field]?.trim();
      if (!value) return badRequest(res, "Complete all delivery address fields.");
      address[field] = value;
    }
    if (!validPhone(address.recipientPhone) || !/^\d{6}$/.test(address.pincode)) {
      return badRequest(res, "Provide a 10-digit mobile number and a six-digit PIN code.");
    }
  }
  const requestedDate = parseDeliveryDate(fulfillment.deliveryDate);
  if (!requestedDate) {
    return badRequest(res, "Provide a valid delivery date or an ISO timestamp with a time zone.");
  }
  const slotStart = bakeryMidnight(requestedDate) + slotHours[timeSlot] * HOUR;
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
      return res.status(404).json({
        success: false,
        message: `Product not found: ${item.productId}`,
      });
    }

    const lead = liveProduct.leadTimeHours ?? 0;
    if (!Number.isFinite(lead) || lead < 0) return badRequest(res, "Product lead time is invalid.");
    maxLeadTimeHours = Math.max(maxLeadTimeHours, lead);

    // Locate specific variant
    const variant = liveProduct.variants.find(
      (v) => v.variantId === item.variantId.trim(),
    );

    if (!variant) {
      return res.status(404).json({
        success: false,
        message: `Variant '${item.variantId}' does not exist for product '${liveProduct.title}'.`,
      });
    }

    if (!Number.isSafeInteger(variant.stock) || variant.stock < item.quantity) {
      return res.status(400).json({
        success: false,
        message: `Insufficient inventory for ${liveProduct.title} (${variant.label}). In stock: ${variant.stock}`,
      });
    }

    const unitPaise = toPaise(variant.price);
    if (unitPaise === null) return badRequest(res, "Product price is invalid.");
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
    return badRequest(res, maxLeadTimeHours
      ? `Choose a later slot. Preparation requires ${maxLeadTimeHours} hour(s) before the slot starts.`
      : "That slot has already started. Please choose a later one.");
  }

  const deliveryFee = method === "pickup" ? 0 : 50;
  const totalPaise = itemsPaise + deliveryFee * 100;
  if (!Number.isSafeInteger(totalPaise) || toPaise(totalPaise / 100) !== totalPaise ||
      (paymentMethod !== "cod" && totalPaise === 0)) {
    return badRequest(res, "Order total is invalid for the selected payment method.");
  }
  const order = new Order({
    customer: req.user.id,
    items: validatedSnapshots,
    customizations,
    fulfillment: { method, timeSlot, shippingAddress: address, deliveryDate: requestedDate },
    pricing: {
      itemsTotal: itemsPaise / 100,
      deliveryFee,
      totalAmount: totalPaise / 100,
    },
    payment: {
      method: paymentMethod,
      status: "pending",
    },
    orderStatus: "placed",
  });
  await order.validate();

  // Recheck availability and the selected variant at the write. Throwing aborts
  // the entire cart, including earlier lines, if stock or pricing has changed.
  try {
    await Order.db.transaction(async session => {
      for (const item of validatedSnapshots) {
        const lead = products.get(String(item.product)).leadTimeHours ?? 0;
        const result = await Product.updateOne(
          {
            _id: item.product,
            isAvailable: true,
            leadTimeHours: lead === 0 ? { $in: [0, null] } : lead,
            variants: { $elemMatch: {
              variantId: item.variantId, price: item.price, stock: { $gte: item.quantity },
            } },
          },
          { $inc: { "variants.$.stock": -item.quantity } },
          { session },
        );
        if (result.modifiedCount !== 1) throw new InventoryChanged();
      }
      await order.save({ session });
    });
  } catch (error) {
    if (!(error instanceof InventoryChanged)) throw error;
    return res.status(409).json({ success: false, message: "Catalog or stock changed. Review your cart and retry." });
  }

  if (order.payment.method === "cod") {
    dispatchOrderConfirmationAlerts(req.user.email, order);
  }

  res.status(201).json({
    success: true,
    message: "Order placed successfully.",
    data: order,
  });
};

// @desc    Get order history for logged-in user
// @route   GET /api/orders/my-orders
// @access  Private (Customer)
exports.getMyOrders = async (req, res) => {
  const { page: rawPage = "1", limit: rawLimit = "20" } = req.query;
  const page = Number(rawPage);
  const limit = Number(rawLimit);
  const skip = (page - 1) * limit;
  if (req.queryPolluted?.page || req.queryPolluted?.limit ||
      ![rawPage, rawLimit].every(value => typeof value === "string" && /^[1-9]\d*$/.test(value)) ||
      !Number.isSafeInteger(page) || limit > 50 || !Number.isSafeInteger(skip)) {
    return badRequest(res, "Use a positive whole page number and a limit from 1 to 50.");
  }
  const filter = { customer: req.user.id };

  const [orders, total] = await Promise.all([
    Order.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    Order.countDocuments(filter),
  ]);

  res.status(200).json({
    success: true,
    count: orders.length,
    total,
    page,
    pages: Math.ceil(total / limit),
    data: orders,
  });
};

// @desc    Get single order details by ID
// @route   GET /api/orders/:id
// @access  Private (Owner or Buyer)
exports.getOrderById = async (req, res) => {
  const order = await Order.findById(req.params.id).populate(
    "customer",
    "name email phone",
  ).lean();

  if (!order) {
    return res.status(404).json({
      success: false,
      message: "Order not found.",
    });
  }

  // RBAC: Customer can only access their own order
  if (
    req.user.role !== "owner" &&
    String(order.customer?._id) !== req.user.id
  ) {
    return res.status(403).json({
      success: false,
      message: "Access denied: You can only view your own orders.",
    });
  }

  res.status(200).json({
    success: true,
    data: order,
  });
};

// @desc    Get all orders across the store
// @route   GET /api/orders
// @access  Private/Owner
exports.getAllOrders = async (req, res) => {
  const { status, date } = req.query;
  const filter = {};
  if (status !== undefined) {
    if (req.queryPolluted?.status || !orderStatuses.includes(status)) return badRequest(res, "Specify one valid order status.");
    filter.orderStatus = status;
  }
  if (date !== undefined) {
    const parsed = parseDeliveryDate(date);
    if (req.queryPolluted?.date || !parsed || date.length !== 10) {
      return badRequest(res, "Specify one valid calendar date as YYYY-MM-DD.");
    }
    const start = bakeryMidnight(parsed);
    filter["fulfillment.deliveryDate"] = { $gte: new Date(start), $lt: new Date(start + DAY) };
  }

  const orders = await Order.find(filter)
    .populate("customer", "name email phone")
    .sort({ createdAt: -1 })
    .lean();

  res.status(200).json({
    success: true,
    count: orders.length,
    data: orders,
  });
};

// Keep the saved state and the same customer fields as the owner's list.
function ownerOrderResponse(updated, populatedOrder) {
  return { ...updated.toObject(), customer: populatedOrder?.customer ?? null };
}

// @desc    Advance kitchen order status
// @route   PUT /api/orders/:id/status
// @access  Private/Owner
exports.updateOrderStatus = async (req, res) => {
  const { orderStatus, paymentStatus } = req.body;
  if ((orderStatus === undefined && paymentStatus === undefined) ||
      (orderStatus !== undefined && !orderStatuses.includes(orderStatus)) ||
      (paymentStatus !== undefined && !paymentStatuses.includes(paymentStatus))) {
    return res.status(400).json({
      success: false,
      message: "Provide a valid order or payment status.",
    });
  }
  const order = await Order.findById(req.params.id);
  if (!order) {
    return res.status(404).json({
      success: false,
      message: "Order not found.",
    });
  }

  if (paymentStatus && order.payment.method !== "cod") {
    return res.status(403).json({ success: false, message: "Online payments require gateway verification." });
  }
  const nextStatus = {
    placed: "confirmed",
    confirmed: "in_kitchen",
    in_kitchen: order.fulfillment.method === "pickup" ? "ready_for_pickup" : "out_for_delivery",
    ready_for_pickup: "delivered",
    out_for_delivery: "delivered",
  };
  if (orderStatus && orderStatus !== nextStatus[order.orderStatus]) {
    return res.status(400).json({ success: false, message: "Invalid order transition. Use the cancellation action to cancel." });
  }
  if (orderStatus && order.payment.method !== "cod" && order.payment.status !== "paid") {
    return res.status(409).json({ success: false, message: "Waiting for online payment verification." });
  }
  const changes = {};
  if (orderStatus) changes.orderStatus = orderStatus;
  if (paymentStatus) changes["payment.status"] = paymentStatus;

  const updated = await Order.findOneAndUpdate(
    { _id: order._id, orderStatus: order.orderStatus, "payment.status": order.payment.status },
    { $set: changes },
    { returnDocument: "after", runValidators: true },
  );
  if (!updated) {
    return res.status(409).json({ success: false, message: "Order changed. Please refresh." });
  }

  const populatedOrder = await Order.findById(updated._id).populate(
    "customer",
    "name email phone",
  );
  if (populatedOrder && populatedOrder.customer?.email) {
    setImmediate(() =>
      sendStatusUpdateEmail(populatedOrder.customer.email, populatedOrder),
    );
  }

  res.status(200).json({
    success: true,
    message: `Order transitioned to '${updated.orderStatus}'.`,
    data: ownerOrderResponse(updated, populatedOrder),
  });
};

// @desc    Cancel order & restock inventory
// @route   PUT /api/orders/:id/cancel
// @access  Private (Customer or Owner)
exports.cancelOrder = async (req, res) => {
  const { reason } = req.body;
  if (reason !== undefined && typeof reason !== "string") {
    return res.status(400).json({ success: false, message: "Cancellation reason must be text." });
  }
  const order = await Order.findById(req.params.id);

  if (!order) {
    return res.status(404).json({
      success: false,
      message: "Order not found.",
    });
  }

  // Restrict authorization
  if (
    req.user.role !== "owner" &&
    order.customer.toString() !== req.user.id
  ) {
    return res.status(403).json({
      success: false,
      message: "Unauthorized to cancel this order.",
    });
  }

  if (!["placed", "confirmed"].includes(order.orderStatus)) {
    return res.status(400).json({ success: false, message: "Only placed or confirmed orders can be cancelled." });
  }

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
    return res.status(409).json({ success: false, message: "Order changed. Please refresh." });
  }

  const populatedOrder = await Order.findById(updated._id).populate(
    "customer",
    req.user.role === "owner" ? "name email phone" : "email",
  );
  if (populatedOrder && populatedOrder.customer?.email) {
    setImmediate(() =>
      sendCancellationEmail(populatedOrder.customer.email, populatedOrder),
    );
  }

  res.status(200).json({
    success: true,
    message: "Order cancelled successfully and inventory restocked.",
    data: req.user.role === "owner"
      ? ownerOrderResponse(updated, populatedOrder)
      : updated,
  });
};