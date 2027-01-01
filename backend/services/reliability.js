'use strict';

const ServiceError = require('./ServiceError');

// Accept both HTTP forms. Bound untrusted dates to a day of automatic deferral.
function retryAfter(value, now = Date.now()) {
  if (typeof value !== 'string' || !value.trim()) return 0;
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Math.max(0, Math.min(delay || 0, 86400000));
}

function retryDelay(attempt, minimum = 0, random = Math.random) {
  // Four automatic retries. Spread workers over a window starting at 1, 2, 4, 8 minutes.
  const base = 60000 * 2 ** Math.min(3, Math.max(0, attempt - 1));
  return Math.max(base, minimum) + Math.floor(random() * base / 4);
}

function providerError(error, message, status = 502) {
  if (error instanceof ServiceError) return error;
  const http = error?.statusCode ?? error?.http_code;
  const permanent = http >= 400 && http < 500 && ![408, 409, 425, 429].includes(http);
  return Object.assign(new ServiceError(status, message), {
    permanent, uncertain: Boolean(error?.uncertain),
    retryMs: retryAfter(error?.retryAfter ?? error?.error?.retryAfter) || (http === 429 ? 30000 : 0),
  });
}

// Per process and operation. A bad upload cannot stop a payment read. Generation
// checks prevent a slow success from closing a more recently opened circuit.
class Circuit {
  constructor(message, clock = Date.now) {
    this.message = message;
    this.clock = clock;
    this.failures = 0;
    this.until = 0;
    this.generation = 0;
    this.probing = false;
  }

  check() {
    const remaining = this.until - this.clock();
    if (this.probing || remaining > 0) {
      throw Object.assign(new ServiceError(503, this.message), {
        deferred: true, retryMs: Math.max(remaining, 5000),
      });
    }
  }

  async run(work) {
    this.check();
    const version = this.generation;
    this.probing = this.until > 0;
    try {
      const value = await work();
      if (version === this.generation) this.reset();
      return value;
    } catch (error) {
      if (version === this.generation) {
        if (error?.permanent && !error?.retryMs) this.reset();
        else if (++this.failures >= 3 || this.probing || error?.retryMs > 0) {
          this.until = this.clock() + Math.max(30000, error?.retryMs || 0);
          this.probing = false;
          this.generation++;
        }
      }
      throw error;
    }
  }

  reset() {
    this.probing = false;
    this.until = this.failures = 0;
  }
}

const checkout = new Circuit('Online checkout is temporarily unavailable. For a new order you can choose cash on delivery.');
const gatewayReads = new Circuit('Payment checks are temporarily unavailable. Do not pay again.');
const mail = new Circuit('Email delivery is temporarily paused.');
const images = new Circuit('Image uploads are temporarily unavailable. Please try again later.');

module.exports = { Circuit, checkout, gatewayReads, mail, images, retryAfter, retryDelay, providerError };
