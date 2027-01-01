const { parseDeliveryDate } = require("../serialization");
const { DAY, bakeryMidnight } = require("../validation");
const Order = require("../models/Order");
const Job = require("../models/Job");
const orderService = require("../services/orderService");
const orderStatuses = Order.schema.path("orderStatus").enumValues;

function badRequest(res, message) {
  return res.status(400).json({ success: false, message });
}

// Only aggregate counts leave the backend. Replays require a trusted operator.
exports.jobSummary = async (_req, res) => {
  const failed = await Job.countDocuments({ state: "failed" });
  res.json({ success: true, data: { failed } });
};

exports.createOrder = async (req, res) => {
  const { order, replayed } = await orderService.createOrder(req.user, req.body, req.get("Idempotency-Key"));
  res.location(`/api/orders/${order._id}`).status(replayed ? 200 : 201).json({
    success: true,
    message: replayed ? "This checkout already has an order." : "Order placed successfully.",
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
  if (![rawPage, rawLimit].every(value => typeof value === "string" && /^[1-9]\d*$/.test(value)) ||
      !Number.isSafeInteger(page) || limit > 50 || !Number.isSafeInteger(skip)) {
    return badRequest(res, "Use a positive whole page number and a limit from 1 to 50.");
  }
  const filter = { customer: req.user.id };

  const [orders, total] = await Promise.all([
    Order.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean(),
    Order.countDocuments(filter),
  ]);

  const pages = Math.ceil(total / limit);
  const pageUrl = number => `/api/orders/my-orders?page=${number}&limit=${limit}`;
  const links = {};
  if (page > 1 && pages) links.prev = pageUrl(Math.min(page - 1, pages));
  if (page < pages) links.next = pageUrl(page + 1);
  if (links.prev || links.next) res.links(links);

  res.status(200).json({
    success: true,
    count: orders.length,
    total,
    page,
    limit,
    pages,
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
    if (!orderStatuses.includes(status)) return badRequest(res, "Specify one valid order status.");
    filter.orderStatus = status;
  }
  if (date !== undefined) {
    const parsed = parseDeliveryDate(date);
    if (!parsed || date.length !== 10) {
      return badRequest(res, "Specify one valid calendar date as YYYY-MM-DD.");
    }
    const start = bakeryMidnight(parsed);
    filter["fulfillment.deliveryDate"] = { $gte: new Date(start), $lt: new Date(start + DAY) };
  }

  const orders = await Order.find(filter)
    .populate("customer", "name email phone")
    .sort({ createdAt: -1, _id: -1 })
    .lean();

  res.status(200).json({
    success: true,
    count: orders.length,
    data: orders,
  });
};

exports.updateOrderStatus = async (req, res) => {
  if (req.method === "PATCH" && Object.keys(req.body).some(key => !["orderStatus", "paymentStatus"].includes(key))) {
    return badRequest(res, "Only orderStatus and paymentStatus can be updated here.");
  }
  const updated = await orderService.updateOrderStatus(req.params.id, req.user, req.body);
  res.status(200).json({
    success: true,
    message: req.body.orderStatus
      ? `Order transitioned to '${updated.orderStatus}'.`
      : "Payment status updated.",
    data: updated,
  });
};

exports.cancelOrder = async (req, res) => {
  const updated = await orderService.cancelOrder(req.params.id, req.user, req.body.reason);
  res.status(200).json({
    success: true,
    message: "Order cancelled successfully and inventory restocked.",
    data: updated,
  });
};
