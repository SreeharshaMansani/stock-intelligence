'use strict';
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const { loadUserWatchlist, editWatchlist } = require('./watchlist');
const { createWatchlistAuth, SESSION_SECONDS } = require('./watchlistAuth');
const { CALLBACK_PATH, TRANSACTION_SECONDS, createGoogleWatchlistSignIn } = require('./watchlistGoogle');

const COOKIE = '__Host-stock-session';
const GOOGLE_COOKIE = '__Host-stock-google';
const API = '/api/watchlist';
const GOOGLE_START = API + '/google/start';
const ASSETS = {
  '/watchlist': ['index.html', 'text/html; charset=utf-8'],
  '/watchlist/': ['index.html', 'text/html; charset=utf-8'],
  '/watchlist/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/watchlist/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/watchlist/google-sign-in.png': ['google-sign-in.png', 'image/png'],
};
const GOOGLE_MESSAGES = {
  GOOGLE_RESTART: 'This Google sign-in attempt expired or was interrupted. Start again from this page.',
  GOOGLE_DENIED: 'Google sign-in was canceled or denied. Try again with an authorized Google account.',
  GOOGLE_EMAIL_UNSUPPORTED: 'Use a verified @gmail.com account.',
  GOOGLE_ACCOUNT_CONFLICT: 'This email is linked to a different Google account. Use the account you previously linked.',
  GOOGLE_UNAVAILABLE: 'Google sign-in could not finish. Try again shortly.',
};
const ERROR_STATUS = {
  INVALID_EMAIL: 400, INVALID_BODY: 400, INVALID_ACTION: 400, INVALID_TICKER: 400, INVALID_COMPANY_NAME: 400,
  TICKER_NOT_VERIFIED: 422, TICKER_VERIFICATION_UNAVAILABLE: 503,
  BODY_TOO_LARGE: 413,
  WATCHLIST_FULL: 409, EDIT_CONFLICT: 409, ACCOUNT_CONFLICT: 409, UNSUPPORTED_MEDIA_TYPE: 415,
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

function cookie(name, value, maxAge, sameSite = 'Strict') {
  return name + '=' + value + '; Max-Age=' + maxAge + '; Path=/; Secure; HttpOnly; SameSite=' + sameSite;
}

function readCookie(req, name) {
  return req.headers.cookie?.split(';').map(part => part.trim())
    .find(part => part.startsWith(name + '='))?.slice(name.length + 1);
}

function createWatchlistHandler({ env = process.env } = {}) {
  const google = createGoogleWatchlistSignIn(env);
  const auth = createWatchlistAuth();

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
      if (path === GOOGLE_START || path === CALLBACK_PATH) {
        if (!google) return send(404, { error: 'NOT_FOUND' });
        if (req.method !== 'GET') {
          res.setHeader('Allow', 'GET');
          return send(405, { error: 'METHOD_NOT_ALLOWED' });
        }
        if (path === GOOGLE_START) {
          const { location, transaction } = google.start();
          res.writeHead(303, { Location: location,
            'Set-Cookie': cookie(GOOGLE_COOKIE, transaction, TRANSACTION_SECONDS, 'Lax') });
        } else {
          const query = new URL(req.url, 'http://localhost').searchParams;
          const cookies = [cookie(GOOGLE_COOKIE, '', 0, 'Lax')];
          let location = '/watchlist';
          try {
            const identity = await google.complete(query, readCookie(req, GOOGLE_COOKIE));
            const session = await auth.signInWithGoogle(identity);
            cookies.push(cookie(COOKIE, session, SESSION_SECONDS));
          } catch (error) {
            const reason = Object.hasOwn(GOOGLE_MESSAGES, error?.code) ? error.code : 'GOOGLE_UNAVAILABLE';
            if (reason === 'GOOGLE_UNAVAILABLE') {
              const status = error?.response?.status;
              const dbCode = error?.code;
              console.warn('[Watchlist] Google sign-in failed', {
                providerStatus: Number.isInteger(status) ? status : undefined,
                databaseCode: Number.isInteger(dbCode) ? dbCode : undefined,
              });
            }
            location += '?google=' + reason;
          }
          res.writeHead(303, { Location: location, 'Set-Cookie': cookies });
        }
        res.end();
        return true;
      }

      if (asset) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.setHeader('Allow', 'GET, HEAD');
          return send(405, { error: 'METHOD_NOT_ALLOWED' });
        }
        const [file, type] = asset;
        let bytes = await readFile(join(__dirname, 'watchlist-ui', file));
        if (file === 'index.html' && !google) bytes = Buffer.from(bytes.toString().replace('<!-- Google sign-in -->', '<p>Google sign-in is unavailable.</p>'));
        if (file === 'index.html' && google) {
          const reason = new URL(req.url, 'http://localhost').searchParams.get('google');
          const feedback = Object.hasOwn(GOOGLE_MESSAGES, reason)
            ? '<p class="message error" role="alert">' + GOOGLE_MESSAGES[reason] + '</p>' : '';
          bytes = Buffer.from(bytes.toString().replace('<!-- Google sign-in -->',
            '<div class="google-sign-in">' + feedback + '<a href="' + GOOGLE_START + '">' +
            '<img src="/watchlist/google-sign-in.png" alt="Sign in with Google" width="180" height="40"></a></div>'));
        }
        res.writeHead(200, { 'Content-Type': type, 'Content-Length': bytes.length });
        res.end(req.method === 'HEAD' ? undefined : bytes);
        return true;
      }

      const action = path.slice(API.length);
      if (!['', '/edit', '/logout'].includes(action)) return send(404, { error: 'NOT_FOUND' });
      const method = action ? 'POST' : 'GET';
      if (req.method !== method) {
        res.setHeader('Allow', method);
        return send(405, { error: 'METHOD_NOT_ALLOWED' });
      }
      const body = action ? await readJson(req) : null;
      const token = readCookie(req, COOKIE);
      if (action === '/logout') {
        await auth.signOut(token);
        res.setHeader('Set-Cookie', cookie(COOKIE, '', 0));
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
      return send(503, { error: 'WATCHLIST_UNAVAILABLE', message: 'The watchlist service is unavailable. Try again.' });
    }
  };
}

module.exports = { createWatchlistHandler };
