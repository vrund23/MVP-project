'use strict';

const { randomUUID } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const streamifier = require('streamifier');
const { uploader } = require('../config/cloudinary');
const logger = require('../logger');
const { requestLogFields } = require('../middleware/requestContext');
const ServiceError = require('./ServiceError');

const { images, providerError } = require('./reliability');
const catalogFolder = 'bakery_catalog';

async function writeImage(buffer, name, response) {
  const stream = uploader.upload_stream({
    folder: catalogFolder, timeout: 15000,
    public_id: name,
    overwrite: false,
    format: 'webp',
    transformation: [{ width: 1000, height: 1000, crop: 'limit', quality: 'auto' }],
  }, (error, result) => error ? response.reject(error) : response.resolve(result));

  await pipeline(streamifier.createReadStream(buffer), stream);
}

async function uploadImage(buffer, trackCreated) {
  const name = randomUUID();
  const publicId = catalogFolder + '/' + name;
  const response = Promise.withResolvers();
  // A provider acknowledgement can arrive before or after a stream failure.
  // Track only confirmed new assets, independently of the stream outcome.
  const confirmed = response.promise.then(result => {
    if (result?.public_id !== publicId || result.error || result.existing || result.overwritten) {
      throw new Error('Unexpected catalog asset');
    }
    trackCreated(publicId);
    return result;
  });
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Upload timeout')), 20000);
  });
  const [result] = await Promise.race([
    Promise.all([confirmed, writeImage(buffer, name, response)]), timeout,
  ]).finally(() => clearTimeout(timer));
  if (result.format !== 'webp' || !Number.isSafeInteger(result.bytes) || result.bytes <= 0) {
    throw new Error('Invalid catalog asset metadata');
  }
  const imageUrl = result.secure_url;
  const url = typeof imageUrl === 'string' && URL.parse(imageUrl);
  if (!url || url.protocol !== 'https:' || url.username || url.password ||
      !/^https:\/\/[^/]/i.test(imageUrl) || /[\s\\\x00-\x1f]/.test(imageUrl)) {
    throw new Error('Invalid catalog asset URL');
  }
  return { imageUrl, publicId, format: result.format, bytes: result.bytes };
}

async function cleanup(ids) {
  const results = await Promise.allSettled(ids.map(async id => (await uploader.destroy(id, { timeout: 15000 }))?.result));
  if (results.some(item => item.status === 'rejected' || !['ok', 'not found'].includes(item.value))) {
    logger.error('Catalog upload cleanup failed', requestLogFields());
  }
}

exports.uploadImages = async buffers => {
  if (!uploader) throw new ServiceError(503, 'Catalog image uploads are unavailable.');
  return images.run(() => uploadBatch(buffers));
};

async function uploadBatch(buffers) {
  const created = [];
  let failed = false;
  function trackCreated(id) {
    // A failed stream may never get a callback. Clean up late successes without
    // keeping the HTTP request open to wait for them.
    if (failed) void cleanup([id]);
    else created.push(id);
  }

  const results = await Promise.allSettled(buffers.map(buffer => uploadImage(buffer, trackCreated)));
  if (results.every(result => result.status === 'fulfilled')) {
    return results.map(result => result.value);
  }

  failed = true;
  await cleanup(created);
  const failure = results.find(item => item.status === 'rejected');
  throw providerError(failure.reason, 'Image upload failed. Please try again.');
}

exports.deleteImage = async publicId => {
  const validSegment = part => part !== '.' && part !== '..' && part === part.trim() &&
    /^[\p{L}\p{M}\p{N} ._+-]+$/u.test(part);
  if (!publicId?.startsWith(catalogFolder + '/') || publicId.length > 255 ||
      !publicId.split('/').every(validSegment)) {
    throw new ServiceError(400, 'A valid catalog image ID is required.');
  }

  if (!uploader) throw new ServiceError(503, 'Catalog image deletion is unavailable.');
  let result;
  try {
    result = await uploader.destroy(publicId, { timeout: 15000 });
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
