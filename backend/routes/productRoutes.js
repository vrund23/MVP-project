// routes/productRoutes.js
const express = require('express');
const router = express.Router();
const {
  getProducts,
  getProductById,
  createProduct,
  updateProduct,
  deleteProduct
} = require('../controllers/productController');
const { protect, authorize } = require('../middleware/auth');

// Cache-Control middleware for public catalog routes (5 min browser cache, 1 min stale-while-revalidate)
const cachePublic = (req, res, next) => {
  res.set('Cache-Control', 'public, max-age=300, stale-while-revalidate=60');
  next();
};

// ==========================================
// PUBLIC / CUSTOMER ACCESS (Read-Only)
// ==========================================
// Customers & visitors can browse cakes, chocolates, and hampers
router.get('/', cachePublic, getProducts);
router.get('/:id', cachePublic, getProductById);

// ==========================================
// OWNER ONLY ACCESS (Full CRUD)
// ==========================================
// Only users with role === 'owner' can create, update, or soft-delete items
router.post('/', protect, authorize('owner'), createProduct);
router.put('/:id', protect, authorize('owner'), updateProduct);
router.delete('/:id', protect, authorize('owner'), deleteProduct);

module.exports = router;