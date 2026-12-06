'use strict';
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const { loadUserWatchlist, editWatchlist } = require('./watchlist');
const { createWatchlistAuth, SESSION_SECONDS } = require('./watchlistAuth');
const { createResendTransport } = require('./email');

const COOKIE = '__Host-stock-session';
const API = '/api/watchlist';
const ASSETS = {
  '/watchlist': ['index.html', 'text/html; charset=utf-8'],
  '/watchlist/': ['index.html', 'text/html; charset=utf-8'],
  '/watchlist/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/watchlist/app.js': ['app.js', 'text/javascript; charset=utf-8'],
};
const ERROR_STATUS = {
  INVALID_EMAIL: 400, INVALID_BODY: 400, INVALID_ACTION: 400, INVALID_TICKER: 400, INVALID_COMPANY_NAME: 400,
  TICKER_NOT_VERIFIED: 422, TICKER_VERIFICATION_UNAVAILABLE: 503,
  INVALID_CODE: 400, CODE_RATE_LIMIT: 429, CODE_UNAVAILABLE: 503, BODY_TOO_LARGE: 413,
  WATCHLIST_FULL: 409, EDIT_CONFLICT: 409, UNSUPPORTED_MEDIA_TYPE: 415,
};
const httpError = (code, message) => Object.assign(new Error(message), { code });

async function readJson(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw httpError('UNSUPPORTED_MEDIA_TYPE', 'Use a JSON request body.');
  }
  const limit = 8192;
  if (Number(req.headers['content-length']) > limit) {
    req.resume();
    throw httpError('BODY_TOO_LARGE', 'The request is too large.');
  }
  const parts = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw httpError('BODY_TOO_LARGE', 'The request is too large.');
    }
    parts.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch {
    // Malformed JSON receives the same response as an unsupported JSON shape.
  }
  throw httpError('INVALID_BODY', 'Enter a valid JSON request.');
}

function cookie(value, maxAge) {
  return COOKIE + '=' + value + '; Max-Age=' + maxAge + '; Path=/; Secure; HttpOnly; SameSite=Strict';
}

function createWatchlistHandler({ env = process.env } = {}) {
  const auth = createWatchlistAuth({
    sendCode: (email, code, id) => createResendTransport(env)({
      to: email, idempotencyKey: 'watchlist-code/' + id, subject: 'Your Stock Intelligence sign-in code',
      html: '<p>Your watchlist sign-in code is <strong>' + code + '</strong>.</p><p>It expires in 10 minutes.</p>',
      text: 'Your watchlist sign-in code is ' + code + '. It expires in 10 minutes.',
    }),
  });

  return async function handleWatchlist(req, res, path) {
    const asset = Object.hasOwn(ASSETS, path) ? ASSETS[path] : null;
    if (!asset && path !== API && !path.startsWith(API + '/')) return false;

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
      return true;
    };
    try {
      if (asset) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.setHeader('Allow', 'GET, HEAD');
          return send(405, { error: 'METHOD_NOT_ALLOWED' });
        }
        const [file, type] = asset;
        const bytes = await readFile(join(__dirname, 'watchlist-ui', file));
        res.writeHead(200, { 'Content-Type': type, 'Content-Length': bytes.length });
        res.end(req.method === 'HEAD' ? undefined : bytes);
        return true;
      }

      const action = path.slice(API.length);
      if (!['', '/code', '/verify', '/edit', '/logout'].includes(action)) return send(404, { error: 'NOT_FOUND' });
      const method = action ? 'POST' : 'GET';
      if (req.method !== method) {
        res.setHeader('Allow', method);
        return send(405, { error: 'METHOD_NOT_ALLOWED' });
      }
      const body = action ? await readJson(req) : null;
      if (action === '/code') return send(200, { challenge: await auth.requestCode(body.email) });
      if (action === '/verify') {
        const session = await auth.verifyCode(body.challenge, body.code);
        res.setHeader('Set-Cookie', cookie(session, SESSION_SECONDS));
        return send(200, { ok: true });
      }
      const token = req.headers.cookie?.split(';').map(part => part.trim())
        .find(part => part.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
      if (action === '/logout') {
        await auth.signOut(token);
        res.setHeader('Set-Cookie', cookie('', 0));
        return send(200, { ok: true });
      }
      const userId = await auth.sessionUser(token);
      if (!userId) return send(401, { error: 'SIGN_IN_REQUIRED', message: 'Sign in to manage your watchlist.' });
      const user = action === '/edit'
        ? await editWatchlist(userId, body.action, body.ticker, body.companyName, { env })
        : await loadUserWatchlist(userId);
      if (!user) return send(401, { error: 'SIGN_IN_REQUIRED', message: 'Sign in again to manage your watchlist.' });
      return send(200, { email: user.email, active: user.active, stocks: user.companies.map(company => company.stock) });
    } catch (error) {
      const status = Object.hasOwn(ERROR_STATUS, error.code) ? ERROR_STATUS[error.code] : null;
      if (status) return send(status, { error: error.code, message: error.message });
      if (path === API + '/code') {
        console.warn('[Watchlist] Code request failed', { databaseCode: Number.isInteger(error.code) ? error.code : undefined,
          duplicateFields: error.code === 11000 ? Object.keys(error.keyPattern || {}) : undefined });
      }
      return send(503, { error: 'WATCHLIST_UNAVAILABLE', message: 'The watchlist service is unavailable. Try again.' });
    }
  };
}

module.exports = { createWatchlistHandler };
