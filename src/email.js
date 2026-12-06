'use strict';
const axios = require('axios');
const { normalizeEmail } = require('./watchlist');
const configError = message => Object.assign(new Error(message), { code: 'EMAIL_CONFIG_ERROR' });

// Validate settings once; the sender returns an accepted message ID or throws.
function createResendTransport(env = process.env, { http = axios } = {}) {
  const apiKey = env.RESEND_API_KEY?.trim();
  const from = env.RESEND_FROM_EMAIL?.trim();
  if (!apiKey || !from || /\s/.test(apiKey)) {
    throw configError('Set RESEND_API_KEY and RESEND_FROM_EMAIL in the server environment');
  }

  return async ({ to, subject, html, text = '', idempotencyKey }) => {
    const recipient = normalizeEmail(to);
    if (!recipient) throw configError('A single valid recipient is required');
    if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9/_-]{1,256}$/.test(idempotencyKey)) {
      throw configError('A valid idempotency key is required');
    }
    const { data, providerStatus } = await http.post('https://api.resend.com/emails', {
      from, to: [recipient], subject, html, text,
    }, {
      headers: { Authorization: `Bearer ${apiKey}`, 'Idempotency-Key': idempotencyKey },
      timeout: 40000, maxRedirects: 0, maxContentLength: 100000,
    }).catch(error => ({ data: null, providerStatus: error?.response?.status }));
    if (data?.error || typeof data?.id !== 'string' || !data.id.trim()) {
      throw Object.assign(new Error('Resend did not confirm email acceptance; reconcile before resending'),
        { code: 'EMAIL_UNCONFIRMED', providerStatus });
    }
    return data.id;
  };
}

module.exports = { createResendTransport };
