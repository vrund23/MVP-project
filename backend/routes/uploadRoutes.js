// routes/uploadRoutes.js
const express = require('express');
const router = express.Router();
const { methodNotAllowed } = require('../middleware/http');

const upload = require('../middleware/upload');
const {
  uploadSingleImage,
  uploadMultipleImages,
  deleteImage
} = require('../controllers/uploadController');

const { protect, authorize } = require('../middleware/auth');

// All upload routes are Owner-Only
const ownerOnly = [protect, authorize('owner')];

// Single file upload (field name: "image")
router.post('/single', ownerOnly, upload.singleImage, uploadSingleImage);

// Multiple files upload (field name: "images", max 5 files)
router.post('/multiple', ownerOnly, upload.multipleImages, uploadMultipleImages);

// Delete asset
router.delete('/:publicId', ownerOnly, deleteImage);

// The DELETE /:publicId route also matches the two literal POST paths.
router.all(['/single', '/multiple'], methodNotAllowed('POST', 'DELETE'));
router.all('/:publicId', methodNotAllowed('DELETE'));

module.exports = router;
