// routes/orderRoutes.js
const express = require('express');
const router = express.Router();
const { requireJson, methodNotAllowed } = require('../middleware/http');

const {
  jobSummary,
  getCustomers,
  performanceReport,
  createOrder,
  getMyOrders,
  getOrderById,
  getAllOrders,
  updateOrderStatus,
  cancelOrder
} = require('../controllers/orderController');

const { protect, authorize } = require('../middleware/auth');
const { checkoutLimiter } = require('../middleware/rateLimiter');

// Guard every operation, leaving method discovery free of login and checkout quotas.
const ownerOnly = [protect, authorize('owner')];
router.post('/', protect, checkoutLimiter, requireJson, createOrder);
router.get('/', ownerOnly, getAllOrders);
router.all('/', methodNotAllowed('GET', 'POST'));

// Resolve this collection before the dynamic order ID for every method.
router.get('/customers', ownerOnly, getCustomers);
router.all('/customers', methodNotAllowed('GET'));
router.get('/performance', ownerOnly, performanceReport);
router.all('/performance', methodNotAllowed('GET'));
router.get('/jobs/summary', ownerOnly, jobSummary);
router.all('/jobs/summary', methodNotAllowed('GET'));
router.get('/my-orders', protect, getMyOrders);
router.all('/my-orders', methodNotAllowed('GET'));

router.get('/:id', protect, getOrderById);
router.patch('/:id', ownerOnly, requireJson, updateOrderStatus);
router.all('/:id', methodNotAllowed('GET', 'PATCH'));

// Only the cancellation operation can restore stock. Old clients use /cancel
// and /status, which share the same handlers and access checks.
router.put('/:id/cancellation', protect, requireJson, cancelOrder);
router.put('/:id/cancel', protect, requireJson, cancelOrder);
router.put('/:id/status', ownerOnly, requireJson, updateOrderStatus);
router.all(['/:id/cancellation', '/:id/cancel', '/:id/status'], methodNotAllowed('PUT'));

module.exports = router;
