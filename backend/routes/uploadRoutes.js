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
router.use(protect);
router.use(authorize('owner'));

// Single file upload (field name: "image")
router.post('/single', upload.singleImage, uploadSingleImage);

// Multiple files upload (field name: "images", max 5 files)
router.post('/multiple', upload.multipleImages, uploadMultipleImages);

// Delete asset
router.delete('/:publicId', deleteImage);

// The DELETE /:publicId route also matches the two literal POST paths.
router.all(['/single', '/multiple'], methodNotAllowed('POST', 'DELETE'));
router.all('/:publicId', methodNotAllowed('DELETE'));

module.exports = router;
