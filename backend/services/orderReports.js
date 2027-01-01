'use strict';

const Order = require('../models/Order');
const Product = require('../models/Product');
const User = require('../models/User');
const { pageResult } = require('../pagination');

// Keep all reductions in integer paise. A cancelled order never contributes
// revenue even while a refund is pending. Paid COD counts toward customer spend.
const netPaise = { $cond: [
  { $and: [{ $eq: ['$payment.status', 'paid'] }, { $ne: ['$orderStatus', 'cancelled'] }] },
  { $subtract: [
    { $round: [{ $multiply: ['$pricing.totalAmount', 100] }, 0] },
    { $ifNull: ['$payment.refundedPaise', 0] },
  ] }, 0,
] };

async function summary(filter, dashboard) {
  const group = { _id: '$orderStatus', count: { $sum: 1 } };
  if (dashboard) {
    group.onlinePaise = { $sum: { $cond: [{ $ne: ['$payment.method', 'cod'] }, netPaise, 0] } };
  }
  const [rows, catalogCount] = await Promise.all([
    Order.aggregate([{ $match: filter }, { $group: group }]),
    dashboard ? Product.countDocuments({}) : undefined,
  ]);
  return {
    statusCounts: Object.fromEntries(rows.map(row => [row._id, row.count])),
    totalOrders: rows.reduce((sum, row) => sum + row.count, 0),
    onlinePaise: dashboard ? rows.reduce((sum, row) => sum + row.onlinePaise, 0) : undefined,
    catalogCount,
  };
}

async function customers(page) {
  const [result] = await Order.aggregate([
    { $group: { _id: '$customer', orderCount: { $sum: 1 }, spendPaise: { $sum: netPaise } } },
    { $lookup: { from: User.collection.name, localField: '_id', foreignField: '_id',
      pipeline: [{ $project: { name: 1, email: 1, phone: 1 } }], as: 'buyer' } },
    { $unwind: '$buyer' },
    { $facet: {
      totals: [{ $count: 'count' }],
      data: [
        { $sort: { spendPaise: -1, _id: 1 } }, { $skip: page.skip }, { $limit: page.limit },
        { $project: { name: '$buyer.name', email: '$buyer.email', phone: '$buyer.phone',
          orderCount: 1, totalSpend: { $divide: ['$spendPaise', 100] } } },
      ],
    } },
  ]);
  return pageResult(page, result.data, result.totals[0]?.count ?? 0);
}

module.exports = { summary, customers };
