'use strict';

const ServiceError = require('./services/ServiceError');

function pagination({ page = '1', limit = '20' }) {
  const skip = (Number(page) - 1) * Number(limit);
  if (![page, limit].every(value => typeof value === 'string' && /^[1-9]\d*$/.test(value)) ||
      Number(limit) > 50 || !Number.isSafeInteger(skip) || skip > 2147483647) {
    throw new ServiceError(400, 'Use a positive page number within range and a limit from 1 to 50.');
  }
  return { page: Number(page), limit: Number(limit), skip };
}

function pageResult({ page, limit }, data, total) {
  return { success: true, count: data.length, total, page, limit, pages: Math.ceil(total / limit), data };
}

function literal(value) {
  return value.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

module.exports = { pagination, pageResult, literal };
