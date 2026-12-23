// routes/paymentRoutes.js
const express = require('express');
const router = express.Router();
const { requireJson, methodNotAllowed } = require('../middleware/http');

const {
  createRazorpayOrder,
  verifyPayment
} = require('../controllers/paymentController');

const { protect } = require('../middleware/auth');

// Both routes require an authenticated user
router.use(protect);

router.post('/create-order', requireJson, createRazorpayOrder);
router.post('/verify', requireJson, verifyPayment);

router.all(['/create-order', '/verify'], methodNotAllowed('POST'));

module.exports = router;
