'use strict';

// Only application-authored messages may cross the HTTP boundary. Unexpected
// database and provider errors must never be wrapped with their raw messages.
class ServiceError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'ServiceError';
    this.status = status;
  }
}

module.exports = ServiceError;
