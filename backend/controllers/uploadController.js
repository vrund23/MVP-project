const uploadService = require('../services/uploadService');

// @desc    Upload single image
// @route   POST /api/upload/single
// @access  Private/Owner
exports.uploadSingleImage = async (req, res) => {
  if (!req.file) {
    return res.status(400).json({
      success: false,
      message: 'No image file provided.'
    });
  }

  const [data] = await uploadService.uploadImages([req.file.buffer]);

  res.status(200).json({
    success: true,
    message: 'Image uploaded successfully.',
    data
  });
};

// @desc    Upload multiple images (up to 5)
// @route   POST /api/upload/multiple
// @access  Private/Owner
exports.uploadMultipleImages = async (req, res) => {
  if (!req.files || req.files.length === 0) {
    return res.status(400).json({
      success: false,
      message: 'No image files provided.'
    });
  }

  const results = await uploadService.uploadImages(req.files.map(file => file.buffer));
  const uploadedData = results.map(({ imageUrl, publicId }) => ({ imageUrl, publicId }));

  res.status(200).json({
    success: true,
    count: uploadedData.length,
    data: uploadedData
  });
};

// @desc    Delete image from Cloudinary by publicId
// @route   DELETE /api/upload/:publicId
// @access  Private/Owner
exports.deleteImage = async (req, res) => {
  await uploadService.deleteImage(req.params.publicId);

  res.status(200).json({
    success: true,
    message: 'Image deleted from Cloudinary successfully.'
  });
};