'use strict';
const { MongoClient } = require('mongodb');
const { prepareLLM, generateReport } = require('../src/llm');
const { createResendTransport } = require('../src/email');
const { normalizeEmail } = require('../src/watchlist');
const { positiveInteger } = require('../src/requestBudget');
const { indianApiBaseUrl } = require('../src/indianApi');

// Validate configuration locally. Never connect, send email, or print secret values.
function checkConfiguration(env) {
  const errors = [];
  const check = (label, operation) => {
    try { operation(); } catch { errors.push(label); }
  };
  if (!env.MONGODB_URI?.trim()) errors.push('MONGODB_URI is required.');
  else check('MONGODB_URI must be a valid MongoDB connection string.', () => new MongoClient(env.MONGODB_URI));
  if (!env.INDIAN_API_KEY?.trim()) errors.push('INDIAN_API_KEY is required.');
  if (!indianApiBaseUrl(env.INDIAN_API_BASE_URL)) errors.push('INDIAN_API_BASE_URL must be an approved IndianAPI host.');
  check('Set valid LLM_* and optional REVIEW_LLM_* settings, including HTTPS URLs and output/input limits.', () =>
    prepareLLM({ env, generate: generateReport, review: generateReport }));
  check('Set RESEND_API_KEY and RESEND_FROM_EMAIL for report and sign-in email.', () => createResendTransport(env));
  if (env.RESEND_FROM_EMAIL) {
    const from = env.RESEND_FROM_EMAIL.trim();
    const address = /^[^<>\r\n]+<([^<>]+)>$/.exec(from)?.[1] || from;
    if (/[\r\n]/.test(from) || !normalizeEmail(address)) errors.push('RESEND_FROM_EMAIL must be an email or Name <email>.');
  }
  if ((env.NODE_ENV === 'production' || env.CRON_SECRET) && !/^[A-Za-z0-9_-]{32,256}$/.test(env.CRON_SECRET || '')) {
    errors.push('CRON_SECRET must contain 32–256 URL-safe characters and match the Worker secret.');
  }
  check('TIMEZONE must be a supported time zone.', () =>
    new Intl.DateTimeFormat('en', { timeZone: env.TIMEZONE || 'Asia/Kolkata' }).format());
  for (const [name, fallback, max] of [
    ['PORT', 3000, 65535], ['CRON_MAX_RUNS_PER_DAY', 3, 10],
    ['INDIAN_API_MAX_ATTEMPTS', 1, Number.MAX_SAFE_INTEGER],
    ['INDIAN_API_MIN_INTERVAL_MS', 1000, 30000], ['LLM_MIN_INTERVAL_MS', 2000, 30000],
    ['LLM_MAX_WAIT_MS', 60000, 120000],
  ]) {
    if (name.endsWith('_MIN_INTERVAL_MS') && (env[name] === '0' || env[name] === 0)) continue;
    check(`${name} must be a valid integer within its supported range.`, () => positiveInteger(env[name], fallback, max));
  }
  return errors;
}

if (require.main === module) {
  require('dotenv').config();
  const [major, minor] = process.versions.node.split('.').map(Number);
  const errors = checkConfiguration(process.env);
  if (major !== 22 || minor < 20) errors.unshift('Use Node.js 22.20 or a newer Node.js 22 release.');
  for (const error of errors) console.error('[Config] ' + error);
  if (errors.length) process.exitCode = 1;
  else console.log('Configuration shape checks passed. Provider access, sender verification, MongoDB permissions, and the matching Worker secret still require deployment verification.');
}
module.exports = { checkConfiguration };
