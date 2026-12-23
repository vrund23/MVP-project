// routes/orderRoutes.js
const express = require('express');
const router = express.Router();
const { requireJson, methodNotAllowed } = require('../middleware/http');

const {
  createOrder,
  getMyOrders,
  getOrderById,
  getAllOrders,
  updateOrderStatus,
  cancelOrder
} = require('../controllers/orderController');

const { protect, authorize } = require('../middleware/auth');
const { checkoutLimiter } = require('../middleware/rateLimiter');

// All order operations require valid authentication
router.use(protect);

// Customer & Shared Routes
router.post('/', checkoutLimiter, requireJson, createOrder);
router.get('/my-orders', getMyOrders);
router.get('/:id', getOrderById);
router.put('/:id/cancel', requireJson, cancelOrder);

// Owner-Only Operational Routes
router.get('/', authorize('owner'), getAllOrders);
router.put('/:id/status', authorize('owner'), requireJson, updateOrderStatus);

router.all('/', methodNotAllowed('GET', 'POST'));
router.all('/:id', methodNotAllowed('GET'));
router.all(['/:id/status', '/:id/cancel'], methodNotAllowed('PUT'));

module.exports = router;
