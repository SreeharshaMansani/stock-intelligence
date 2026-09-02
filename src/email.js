'use strict';
const axios = require('axios');


async function sendReport(html, date) {
  let apiKey = '';
  let to = [];
  let from = 'Stock Intelligence Bot <onboarding@resend.dev>';

  try {
    const { getConfig } = require('./config');
    apiKey = getConfig('RESEND_API_KEY') || process.env.RESEND_API_KEY;
    const toStr = getConfig('REPORT_TO') || process.env.REPORT_TO || '';
    to = toStr.split(',').map(e => e.trim()).filter(Boolean);
    from = getConfig('RESEND_FROM_EMAIL') || process.env.RESEND_FROM_EMAIL || from;
  } catch {
    apiKey = process.env.RESEND_API_KEY;
    to = (process.env.REPORT_TO || '').split(',').map(e => e.trim()).filter(Boolean);
    from = process.env.RESEND_FROM_EMAIL || from;
  }
  const subject = `📊 Stock Intelligence — ${date}`;

  const cleanApiKey = apiKey.trim().replace(/^['"]|['"]$/g, '');

  console.log(`[Email] Sending email via Resend HTTP REST API to ${to.join(', ')}...`);

  try {
    const res = await axios.post('https://api.resend.com/emails', {
      from: from,
      to: to,
      subject: subject,
      html: html
    }, {
      headers: {
        'Authorization': `Bearer ${cleanApiKey}`,
        'Content-Type': 'application/json'
      },
      timeout: 40000
    });

    console.log(`[Email] ✓ Report sent via Resend API to ${to.join(', ')} (ID: ${res.data?.id})`);
  } catch (err) {
    const detail = err.response?.data?.message || err.message;
    console.error(`[Email] ✗ Resend API error (${err.response?.status || 'Network'}): ${detail}`);
    throw new Error(`Resend: ${detail}`);
  }
}

module.exports = { sendReport };
