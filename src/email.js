'use strict';
const axios = require('axios');
const { randomUUID } = require('node:crypto');
const { OAuth2Client } = require('google-auth-library');
const { normalizeEmail } = require('./watchlist');

function createGmailTransport(env, { http = axios, client } = {}) {
  if (!env.GMAIL_REFRESH_TOKEN || !env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    throw Object.assign(new Error('Authorize a Gmail sender before sending reports'), { code: 'EMAIL_CONFIG_ERROR' });
  }
  const oauth = client || new OAuth2Client(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET);
  oauth.setCredentials({ refresh_token: env.GMAIL_REFRESH_TOKEN });
  return async ({ to, subject, html, text = '' }) => {
    const recipient = normalizeEmail(to);
    if (!recipient) throw new Error('Invalid report recipient');
    const boundary = randomUUID();
    const part = (type, body) => [
      '--' + boundary, 'Content-Type: text/' + type + '; charset=UTF-8',
      'Content-Transfer-Encoding: base64', '',
      Buffer.from(body).toString('base64').replace(/.{76}/g, '$&\r\n'),
    ];
    const mime = ['To: ' + recipient, 'Subject: =?UTF-8?B?' + Buffer.from(subject).toString('base64') + '?=',
      'MIME-Version: 1.0', 'Content-Type: multipart/alternative; boundary="' + boundary + '"', '',
      ...part('plain', text), ...part('html', html), '--' + boundary + '--', ''].join('\r\n');
    try {
      const { token } = await oauth.getAccessToken();
      if (!token) throw new Error();
      const { data } = await http.post('https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
        { raw: Buffer.from(mime).toString('base64url') },
        { headers: { Authorization: 'Bearer ' + token }, timeout: 40000, maxRedirects: 0 });
      if (typeof data?.id !== 'string' || !data.id.trim() || data.error) throw new Error();
      return data.id;
    } catch {
      throw Object.assign(new Error('Gmail did not confirm report delivery'), { code: 'EMAIL_UNCONFIRMED' });
    }
  };
}
module.exports = { createGmailTransport };
