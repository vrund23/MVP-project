const credentials = require('./environment').cloudinaryConfig();

if (credentials) {
  const cloudinary = require('cloudinary').v2;
  cloudinary.config(credentials);
  module.exports = cloudinary;
} else {
  module.exports = { uploader: null };
}
