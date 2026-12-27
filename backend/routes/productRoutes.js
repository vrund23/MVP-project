// routes/productRoutes.js
const express = require('express');
const router = express.Router();
const { requireJson, methodNotAllowed } = require('../middleware/http');
const {
  getProducts,
  getOwnerProducts,
  getOwnerProductById,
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
const ownerOnly = [protect, authorize('owner')];
router.get('/owner/catalog', ownerOnly, getOwnerProducts);
router.get('/owner/catalog/:id', ownerOnly, getOwnerProductById);
router.all(['/owner/catalog', '/owner/catalog/:id'], methodNotAllowed('GET'));

router.post('/', ownerOnly, requireJson, createProduct);
router.patch('/:id', ownerOnly, requireJson, updateProduct);
// Existing clients use PUT for partial edits.
router.put('/:id', ownerOnly, requireJson, updateProduct);
router.delete('/:id', ownerOnly, deleteProduct);

router.all('/', methodNotAllowed('GET', 'POST'));
router.all('/:id', methodNotAllowed('GET', 'PATCH', 'PUT', 'DELETE'));

module.exports = router;
