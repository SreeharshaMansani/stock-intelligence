'use strict';
const axios = require('axios');
const { getConfigDb } = require('./mongoClient');
const EMAIL_KEYS = ['RESEND_API_KEY', 'RESEND_FROM_EMAIL', 'REPORT_TO'];
const configError = message => Object.assign(new Error(message), { code: 'EMAIL_CONFIG_ERROR' });
const clean = value => typeof value === 'string' ? value.trim() : '';

async function loadEmailSettings({ env = process.env, getDb = getConfigDb } = {}) {
  const settings = Object.fromEntries(EMAIL_KEYS.map(key => [key, clean(env[key])]));
  if (EMAIL_KEYS.some(key => !settings[key]) && env.MONGODB_URI) {
    let rows;
    try { rows = await (await getDb()).collection('app_config').find({ key: { $in: EMAIL_KEYS } }).toArray(); }
    catch { throw configError('Could not load legacy email settings from MongoDB'); }
    for (const row of rows) {
      if (EMAIL_KEYS.includes(row.key) && !settings[row.key]) settings[row.key] = clean(row.value);
    }
  }
  return settings;
}

function createResendTransport(settings, { http = axios } = {}) {
  const missing = EMAIL_KEYS.filter(key => !clean(settings[key]));
  if (missing.length) throw configError(`Email settings required: ${missing.join(', ')} (environment or app_config)`);
  const apiKey = clean(settings.RESEND_API_KEY).replace(/^(['"])(.*)\1$/, '$2');
  const from = clean(settings.RESEND_FROM_EMAIL);
  const to = [...new Set(clean(settings.REPORT_TO).split(',').map(clean).filter(Boolean))];
  const address = /^[^\s<>@,]+@[^\s<>@,]+\.[^\s<>@,]+$/;
  const sender = from.match(/^[^<>\r\n]+<([^<>\r\n]+)>$/)?.[1] || from;
  if (!apiKey || !address.test(sender) || !to.length || to.length > 50 || to.some(value => !address.test(value)) || /[\r\n]/.test(apiKey)) {
    throw configError('Invalid email sender, recipients or API-key format');
  }
  return async message => {
    if (typeof message.idempotencyKey !== 'string' || !/^[A-Za-z0-9/_-]{1,256}$/.test(message.idempotencyKey) ||
        typeof message.subject !== 'string' || !message.subject.trim() || /[\r\n]/.test(message.subject) ||
        typeof message.html !== 'string' || !message.html.trim()) throw configError('A stored report, subject and idempotency key are required');
    try {
      const response = await http.post('https://api.resend.com/emails', {
        from, to, subject: message.subject, html: message.html, text: message.text || '',
      }, { headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json',
        'Idempotency-Key': message.idempotencyKey }, timeout: 40000, maxRedirects: 0, maxContentLength: 100000 });
      if (response.status < 200 || response.status >= 300 || response.data?.error ||
          typeof response.data?.id !== 'string' || !response.data.id.trim()) throw new Error('Unconfirmed acceptance');
      return { status: 'SENT', messageId: response.data.id };
    } catch {
      // No automatic send retry and no Axios error/body/header exposure.
      throw Object.assign(new Error('Resend did not confirm email acceptance; reconcile before resending'), { code: 'EMAIL_UNCONFIRMED' });
    }
  };
}

module.exports = { loadEmailSettings, createResendTransport };
