const { parseDeliveryDate } = require("../serialization");
const { DAY, bakeryMidnight } = require("../validation");
const { Types } = require("mongoose");
const Order = require("../models/Order");
const Job = require("../models/Job");
const orderService = require("../services/orderService");
const { pagination, pageResult, literal } = require("../pagination");
const reports = require("../services/orderReports");
const { snapshot, timed } = require("../services/performance");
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
  const { page, limit, skip } = pagination(req.query);
  const filter = { customer: req.user.id };

  const [orders, total] = await timed("orderHistoryDb", () => Promise.all([
    Order.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean(),
    Order.countDocuments(filter),
  ]));

  const pages = Math.ceil(total / limit);
  const pageUrl = number => `/api/orders/my-orders?page=${number}&limit=${limit}`;
  const links = {};
  if (page > 1 && pages) links.prev = pageUrl(Math.min(page - 1, pages));
  if (page < pages) links.next = pageUrl(page + 1);
  if (links.prev || links.next) res.links(links);

  res.json(pageResult({ page, limit }, orders, total));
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
  const page = pagination(req.query);
  const { status, date, search, summary } = req.query;
  if (summary !== undefined && !["dashboard", "counts"].includes(summary)) {
    return badRequest(res, "Choose dashboard or counts.");
  }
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

  if (search !== undefined) {
    if (!search.trim() || search.length > 100 || search.includes("\0")) {
      return badRequest(res, "Enter an order number or item title up to 100 characters.");
    }
    const number = /^#?([0-9a-f]{8}|[0-9a-f]{24})$/i.exec(search.trim());
    if (number?.[1].length === 24) filter._id = new Types.ObjectId(number[1]);
    else if (number) filter.$expr = { $regexMatch: { input: { $toString: "$_id" }, regex: number[1].toLowerCase() + "$" } };
    else filter["items.title"] = { $regex: literal(search), $options: "i" };
  }
  // Counts cover every status for this search, even while viewing a filtered page.
  const { orderStatus, ...scope } = filter;
  const dashboard = summary === "dashboard";
  const fields = dashboard ? "customer orderStatus pricing.totalAmount createdAt items.title" : null;
  const [orders, totals] = await timed("ownerOrdersDb", () => Promise.all([
    Order.find(filter, fields).populate("customer", dashboard ? "name" : "name email phone")
      .sort({ createdAt: -1, _id: -1 }).skip(page.skip).limit(page.limit).lean(),
    summary ? reports.summary(scope, dashboard) : Order.countDocuments(filter),
  ]));
  const total = !summary ? totals : orderStatus ? totals.statusCounts[orderStatus] ?? 0 : totals.totalOrders;
  res.json({ ...pageResult(page, orders, total), summary: summary ? totals : undefined });
};

exports.getCustomers = async (req, res) => {
  const page = pagination(req.query);
  res.json(await timed("customerReportDb", () => reports.customers(page)));
};

exports.performanceReport = async (_req, res) => {
  const oldest = await Job.findOne({ state: "queued" }).sort({ dueAt: 1, _id: 1 }).select("dueAt").lean();
  res.json({ success: true, data: {
    ...snapshot(), queueDelayMs: oldest ? Math.max(0, Date.now() - oldest.dueAt.getTime()) : 0,
  } });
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
