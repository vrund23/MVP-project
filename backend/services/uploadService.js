'use strict';

const { randomUUID } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const streamifier = require('streamifier');
const { uploader } = require('../config/cloudinary');
const { requestLogFields } = require('../middleware/requestContext');
const ServiceError = require('./ServiceError');

const catalogFolder = 'bakery_catalog';

async function uploadImage(buffer, created) {
  const name = randomUUID();
  const publicId = catalogFolder + '/' + name;
  const response = Promise.withResolvers();
  const stream = uploader.upload_stream({
    folder: catalogFolder,
    public_id: name,
    overwrite: false,
    format: 'webp',
    transformation: [{ width: 1000, height: 1000, crop: 'limit', quality: 'auto' }],
  }, (error, result) => error ? response.reject(error) : response.resolve(result));

  // The stream can fail independently of the Cloudinary response callback.
  const [result] = await Promise.all([
    response.promise,
    pipeline(streamifier.createReadStream(buffer), stream),
  ]);
  if (result?.public_id !== publicId || result.error || result.existing || result.overwritten) {
    throw new Error('Unexpected catalog asset');
  }
  // Only assets confirmed as newly created by this operation can be rolled back.
  created.push(publicId);
  const imageUrl = result.secure_url;
  const url = typeof imageUrl === 'string' && URL.parse(imageUrl);
  if (!url || url.protocol !== 'https:' || url.username || url.password ||
      !/^https:\/\/[^/]/i.test(imageUrl) || /[\s\\\x00-\x1f]/.test(imageUrl)) {
    throw new Error('Invalid catalog asset URL');
  }
  return { imageUrl, publicId, format: result.format, bytes: result.bytes };
}

exports.uploadImages = async buffers => {
  const created = [];
  // Wait for late successes before cleaning up a failed batch.
  const results = await Promise.allSettled(buffers.map(buffer => uploadImage(buffer, created)));
  if (results.every(result => result.status === 'fulfilled')) {
    return results.map(result => result.value);
  }

  const cleanup = await Promise.allSettled(created.map(async id => uploader.destroy(id)));
  if (cleanup.some(item => item.status === 'rejected' || !['ok', 'not found'].includes(item.value?.result))) {
    console.error('Catalog upload cleanup failed', requestLogFields());
  }
  throw new ServiceError(502, 'Image upload failed. Please try again.');
};

exports.deleteImage = async publicId => {
  const validSegment = part => part !== '.' && part !== '..' && part === part.trim() &&
    /^[\p{L}\p{M}\p{N} ._+-]+$/u.test(part);
  if (!publicId?.startsWith(catalogFolder + '/') || publicId.length > 255 ||
      !publicId.split('/').every(validSegment)) {
    throw new ServiceError(400, 'A valid catalog image ID is required.');
  }

  let result;
  try {
    result = await uploader.destroy(publicId);
  } catch {
    throw new ServiceError(502, 'Image deletion failed. Please try again.');
  }
  if (result?.result === 'not found') {
    throw new ServiceError(400, 'Failed to delete asset or asset does not exist.');
  }
  if (result?.result !== 'ok') {
    throw new ServiceError(502, 'Image deletion failed. Please try again.');
  }
};
