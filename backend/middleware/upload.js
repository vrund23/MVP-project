// middleware/upload.js
const multer = require('multer');

// Store file as a buffer in memory rather than writing to disk
const storage = multer.memoryStorage();

// Accept only image formats (JPEG, PNG, WebP)
const fileFilter = (req, file, cb) => {
  const allowedMimeTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/jpg'];

  if (allowedMimeTypes.includes(file.mimetype)) {
    cb(null, true);
  } else {
    const error = new Error('Unsupported image type');
    error.code = 'UNSUPPORTED_IMAGE_TYPE';
    cb(error);
  }
};

const upload = multer({
  storage,
  limits: {
    fileSize: 10 * 1024 * 1024 // 10 MB file size limit
  },
  fileFilter
});

// Handle multipart parsing failures here, before calling the Cloudinary controller.
function parseImages(parser) {
  return (req, res, next) => {
    if (!req.is('multipart/form-data')) {
      return res.status(415).json({ success: false, message: 'Use multipart/form-data for images.' });
    }
    parser(req, res, (err) => {
      if (!err) return next();
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ success: false, message: 'Image exceeds the 10 MiB limit.' });
      }
      if (err.code === 'UNSUPPORTED_IMAGE_TYPE') {
        return res.status(415).json({ success: false, message: 'Use a JPEG, PNG or WebP image.' });
      }
      return res.status(400).json({ success: false, message: 'Invalid multipart upload.' });
    });
  };
}

exports.singleImage = parseImages(upload.single('image'));
exports.multipleImages = parseImages(upload.array('images', 5));
