// controllers/uploadController.js
const streamifier = require('streamifier');
const cloudinary = require('../config/cloudinary');

const catalogFolder = 'bakery_catalog';

// Helper to wrap Cloudinary upload_stream in a Promise
const uploadToCloudinaryStream = fileBuffer => {
  return new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder: catalogFolder,
        format: 'webp',               // Automatically convert to lightweight WebP
        transformation: [
          { width: 1000, height: 1000, crop: 'limit', quality: 'auto' } // Optimize quality & dimensions
        ]
      },
      (error, result) => {
        if (error) return reject(error);
        resolve(result);
      }
    );

    streamifier.createReadStream(fileBuffer).pipe(uploadStream);
  });
};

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

  const result = await uploadToCloudinaryStream(req.file.buffer);

  res.status(200).json({
    success: true,
    message: 'Image uploaded successfully.',
    data: {
      imageUrl: result.secure_url,
      publicId: result.public_id,
      format: result.format,
      bytes: result.bytes
    }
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

  const uploadPromises = req.files.map((file) =>
    uploadToCloudinaryStream(file.buffer)
  );

  const results = await Promise.all(uploadPromises);

  const uploadedData = results.map((result) => ({
    imageUrl: result.secure_url,
    publicId: result.public_id
  }));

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
  // Cloudinary folder ids contain slashes (e.g. bakery_catalog/xyz)
  const { publicId } = req.params;

  const validSegment = part => part !== '.' && part !== '..' && part === part.trim() &&
    /^[\p{L}\p{M}\p{N} ._+-]+$/u.test(part);
  if (!publicId?.startsWith(catalogFolder + '/') || publicId.length > 255 ||
      !publicId.split('/').every(validSegment)) {
    return res.status(400).json({
      success: false,
      message: 'A valid catalog image ID is required.'
    });
  }

  const result = await cloudinary.uploader.destroy(publicId);

  if (result.result !== 'ok') {
    return res.status(400).json({
      success: false,
      message: 'Failed to delete asset or asset does not exist.'
    });
  }

  res.status(200).json({
    success: true,
    message: 'Image deleted from Cloudinary successfully.'
  });
};