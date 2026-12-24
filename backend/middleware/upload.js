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
    fileSize: 10 * 1024 * 1024,
    files: 5,
    fields: 0,
    parts: 5
  },
  fileFilter
});

// Check the whole batch before starting any upload. Cloudinary still decodes
// the full image during conversion, which a signature check cannot replace.
const pngHeader = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
function matchesImageType({ buffer, mimetype }) {
  if (mimetype === 'image/png') {
    return buffer.length >= 45 && buffer.subarray(0, pngHeader.length).equals(pngHeader) &&
      buffer.toString('latin1', buffer.length - 8, buffer.length - 4) === 'IEND';
  }
  if (mimetype === 'image/jpeg' || mimetype === 'image/jpg') {
    return buffer.length > 5 && buffer.readUIntBE(0, 3) === 0xffd8ff &&
      buffer.readUInt16BE(buffer.length - 2) === 0xffd9;
  }
  return mimetype === 'image/webp' && buffer.length > 20 &&
    buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.readUInt32LE(4) === buffer.length - 8 &&
    buffer.toString('latin1', 8, 12) === 'WEBP' &&
    ['VP8 ', 'VP8L', 'VP8X'].includes(buffer.toString('latin1', 12, 16));
}

// Handle multipart parsing failures here, before calling the Cloudinary controller.
function parseImages(parser) {
  return (req, res, next) => {
    if (!req.is('multipart/form-data')) {
      return res.status(415).json({ success: false, message: 'Use multipart/form-data for images.' });
    }
    parser(req, res, (err) => {
      if (!err) {
        const files = req.file ? [req.file] : req.files;
        if (!files?.length || files.some(file => !file.size)) {
          return res.status(400).json({ success: false, message: 'Provide a nonempty image file.' });
        }
        if (!files.every(matchesImageType)) {
          return res.status(415).json({ success: false, message: 'Image content does not match its type.' });
        }
        return next();
      }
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
