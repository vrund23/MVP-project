'use strict';

const router = require('express').Router();
const { protect, authorize } = require('../middleware/auth');
const { requireJson, methodNotAllowed } = require('../middleware/http');
const delivery = require('../services/deliveryService');
const { quoteDelivery } = require('../services/orderService');

const owner = [protect, authorize('owner')];
router.get('/zones', owner, async (_req, res) => {
  res.json({ success: true, data: await delivery.read() });
});
router.put('/zones', owner, requireJson, async (req, res) => {
  res.json({ success: true, data: await delivery.save(req.body) });
});
router.all('/zones', methodNotAllowed('GET', 'PUT'));

// Keep PIN codes and cart details out of URLs and shared caches.
router.post('/quote', protect, requireJson, async (req, res) => {
  res.json({ success: true, data: await quoteDelivery(req.body) });
});
router.all('/quote', methodNotAllowed('POST'));

module.exports = router;
