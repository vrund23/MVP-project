'use strict';

const nodemailer = require('nodemailer');

async function post(url, options) {
  const response = await fetch(url, {
    ...options, method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new Error('Gmail request failed'), {
      statusCode: response.status, rejected: response.status < 500 && response.status !== 408,
      retryAfter: response.headers.get('retry-after'),
    });
  }
  return response.json();
}

module.exports = function gmailTransport(credentials) {
  const mime = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' });
  let token, expiresAt, pending;

  async function refresh() {
    const result = await post('https://oauth2.googleapis.com/token', {
      body: new URLSearchParams({ ...credentials, grant_type: 'refresh_token' }),
    });
    if (typeof result?.access_token !== 'string' || !result.access_token.trim() ||
        !Number.isFinite(result.expires_in) || result.expires_in <= 0) {
      throw new Error('Gmail authorization failed');
    }
    expiresAt = Date.now() + (result.expires_in - 60) * 1000;
    token = result.access_token;
    return token;
  }

  return {
    async sendMail(message) {
      // The receipt and kitchen alert can start together. Share only token refresh.
      const { message: bytes } = await mime.sendMail(message);
      if (!token || Date.now() >= expiresAt) {
        pending ??= refresh().finally(() => { pending = undefined; });
        await pending;
      }
      // Never retry an ambiguous message submission or fall back to another provider.
      try {
        const result = await post('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ raw: bytes.toString('base64url') }),
        });
        if (!result?.id || typeof result.id !== 'string') throw new Error('Missing Gmail acknowledgement');
      } catch (error) {
        if (error?.statusCode === 401) token = undefined;
        throw Object.assign(new Error('Gmail request failed'), {
          uncertain: !error?.rejected, statusCode: error?.statusCode, retryAfter: error?.retryAfter,
        });
      }
    },
  };
};
