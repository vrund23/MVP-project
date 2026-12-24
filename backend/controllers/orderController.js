const {
  sendStatusUpdateEmail,
  sendCancellationEmail,
} = require("../services/emailService");
const { isObject, textFields, parseDeliveryDate } = require("../serialization");
const Order = require("../models/Order");
const Product = require("../models/Product");
const {
  dispatchOrderConfirmationAlerts,
} = require("../services/notificationService");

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

  const validItems = items.every(item =>
    isObject(item) && typeof item.productId === "string" &&
    /^[a-f0-9]{24}$/i.test(item.productId) &&
    typeof item.variantId === "string" && item.variantId.trim() &&
    Number.isSafeInteger(item.quantity) && item.quantity > 0
  );
  if (!validItems) {
    return res.status(400).json({
      success: false,
      message: "Each item needs a product ID, variant ID and positive whole quantity.",
    });
  }

  if (!isObject(fulfillment) || typeof fulfillment.timeSlot !== "string" ||
      (fulfillment.method !== undefined && typeof fulfillment.method !== "string") ||
      typeof paymentMethod !== "string") {
    return res.status(400).json({ success: false, message: "Invalid fulfillment or payment details." });
  }
  const { shippingAddress = {} } = fulfillment;
  if (!textFields(customizations, ["cakeMessage", "greetingCardMessage", "dietaryNote"]) ||
      !textFields(shippingAddress, ["recipientName", "recipientPhone", "street", "city", "pincode"])) {
    return res.status(400).json({ success: false, message: "Notes and address fields must be text." });
  }

  const requestedDate = parseDeliveryDate(fulfillment.deliveryDate);
  if (!requestedDate) {
    return res.status(400).json({
      success: false,
      message: "Provide a valid delivery date or an ISO timestamp with a time zone.",
    });
  }

  let calculatedItemsTotal = 0;
  let maxLeadTimeHours = 0;
  const validatedSnapshots = [];
  const stockDeductionQueue = [];

  // 1. Live Database Validation: Price integrity & Stock availability
  for (const item of items) {
    const liveProduct = await Product.findById(item.productId);
    if (!liveProduct) {
      return res.status(404).json({
        success: false,
        message: `Product not found: ${item.productId}`,
      });
    }

    // Check lead time
    if (
      liveProduct.leadTimeHours &&
      liveProduct.leadTimeHours > maxLeadTimeHours
    ) {
      maxLeadTimeHours = liveProduct.leadTimeHours;
    }

    // Locate specific variant
    const variant = liveProduct.variants.find(
      (v) => v.variantId === item.variantId,
    );

    if (!variant) {
      return res.status(404).json({
        success: false,
        message: `Variant '${item.variantId}' does not exist for product '${liveProduct.title}'.`,
      });
    }

    if (variant.stock < item.quantity) {
      return res.status(400).json({
        success: false,
        message: `Insufficient inventory for ${liveProduct.title} (${variant.label}). In stock: ${variant.stock}`,
      });
    }

    const itemTotal = variant.price * item.quantity;
    calculatedItemsTotal += itemTotal;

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

    stockDeductionQueue.push({
      productId: liveProduct._id,
      variantId: variant.variantId,
      quantity: item.quantity,
    });
  }

   // 2. Lead Time Enforcement
  const earliestPossibleDate = new Date(
    Date.now() + maxLeadTimeHours * 60 * 60 * 1000,
  );
  if (requestedDate < earliestPossibleDate) {
    return res.status(400).json({
      success: false,
      message: `Selected date does not meet prep lead-time of ${maxLeadTimeHours} hour(s). Earliest available is: ${earliestPossibleDate.toLocaleString()}`,
    });
  }

  // 3. Validate the complete order, including schema enums and note lengths, before stock writes.
  const deliveryFee = fulfillment.method === "pickup" ? 0 : 50;
  const finalAmount = calculatedItemsTotal + deliveryFee;

  if (!Number.isFinite(finalAmount)) {
    return res.status(400).json({ success: false, message: "Order total is out of range." });
  }
  const order = new Order({
    customer: req.user.id,
    items: validatedSnapshots,
    customizations,
    fulfillment: { ...fulfillment, deliveryDate: requestedDate },
    pricing: {
      itemsTotal: calculatedItemsTotal,
      deliveryFee,
      totalAmount: finalAmount,
    },
    payment: {
      method: paymentMethod,
      status: "pending",
    },
    orderStatus: "placed",
  });
  await order.validate();

  // 4. Atomic Stock Decrement ($inc: -qty)
  for (const deduction of stockDeductionQueue) {
    const updateResult = await Product.updateOne(
      {
        _id: deduction.productId,
        "variants.variantId": deduction.variantId,
        "variants.stock": { $gte: deduction.quantity },
      },
      {
        $inc: { "variants.$.stock": -deduction.quantity },
      },
    );

    if (updateResult.modifiedCount === 0) {
      return res.status(400).json({
        success: false,
        message:
          "Inventory changed during checkout. Please review cart and retry.",
      });
    }
  }

  await order.save();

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
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(50, parseInt(req.query.limit) || 20);
  const skip = (page - 1) * limit;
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
    order.customer._id.toString() !== req.user.id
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
  let filter = {};

  if (status) filter.orderStatus = status;
  if (date) {
    const queryDate = new Date(date);
    const nextDay = new Date(queryDate);
    nextDay.setDate(nextDay.getDate() + 1);
    filter["fulfillment.deliveryDate"] = { $gte: queryDate, $lt: nextDay };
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
  if (!textFields(req.body, ["orderStatus", "paymentStatus"]) || (!orderStatus && !paymentStatus)) {
    return res.status(400).json({
      success: false,
      message: "Provide an order or payment status.",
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