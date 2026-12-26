// routes/productRoutes.js
const express = require('express');
const router = express.Router();
const { requireJson, methodNotAllowed } = require('../middleware/http');
const {
  getProducts,
  getOwnerProducts,
  getProductById,
  createProduct,
  updateProduct,
  deleteProduct
} = require('../controllers/productController');
const { protect, authorize } = require('../middleware/auth');

// ==========================================
// PUBLIC / CUSTOMER ACCESS (Read-Only)
// ==========================================
// Customers & visitors can browse cakes, chocolates, and hampers
router.get('/', getProducts);
router.get('/:id', getProductById);

// ==========================================
// OWNER ONLY ACCESS (Full CRUD)
// ==========================================
router.get('/owner/catalog', protect, authorize('owner'), getOwnerProducts);
router.all('/owner/catalog', methodNotAllowed('GET'));

// Only users with role === 'owner' can create, update, or soft-delete items
router.post('/', protect, authorize('owner'), requireJson, createProduct);
router.put('/:id', protect, authorize('owner'), requireJson, updateProduct);
router.delete('/:id', protect, authorize('owner'), deleteProduct);

router.all('/', methodNotAllowed('GET', 'POST'));
router.all('/:id', methodNotAllowed('GET', 'PUT', 'DELETE'));

module.exports = router;
