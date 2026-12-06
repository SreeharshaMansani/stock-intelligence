'use strict';
const { createHash, randomBytes } = require('node:crypto');
const { OAuth2Client } = require('google-auth-library');
const { normalizeEmail } = require('./watchlist');

const CALLBACK_PATH = '/api/watchlist/google/callback';
const TRANSACTION_SECONDS = 10 * 60;
const TRANSACTION_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const randomToken = () => randomBytes(32).toString('base64url');
const signInError = code => Object.assign(new Error('Google sign-in could not finish.'), { code });

function googleWatchlistConfig(env) {
  const clientId = env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim();
  const redirectUri = env.GOOGLE_REDIRECT_URI?.trim();
  if (!clientId && !clientSecret && !redirectUri) return null;

  const redirect = URL.canParse(redirectUri) ? new URL(redirectUri) : null;
  const local = env.NODE_ENV !== 'production' && redirect?.protocol === 'http:' && redirect.hostname === 'localhost';
  if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(clientId || '') || !clientSecret || /\s/.test(clientSecret) ||
      !redirect || (redirect.protocol !== 'https:' && !local) || redirect.href !== redirect.origin + CALLBACK_PATH) {
    throw new Error('Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and GOOGLE_REDIRECT_URI for Google watchlist sign-in.');
  }
  return { clientId, clientSecret, redirectUri: redirect.href };
}

function createGoogleWatchlistSignIn(env) {
  const config = googleWatchlistConfig(env);
  if (!config) return null;
  const client = new OAuth2Client({ ...config, transporterOptions: { timeout: 10000 } });

  function start() {
    const state = randomToken();
    const verifier = randomToken();
    const nonce = randomToken();
    const location = client.generateAuthUrl({
      scope: ['openid', 'email'],
      prompt: 'select_account',
      state,
      nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    });
    return { transaction: [state, verifier, nonce].join('.'), location };
  }

  async function complete(query, transaction) {
    const parts = transaction?.split('.') || [];
    const [state, verifier, nonce] = parts;
    if (parts.length !== 3 || !parts.every(value => TRANSACTION_TOKEN.test(value)) ||
        query.getAll('state').length !== 1 || query.get('state') !== state) {
      throw signInError('GOOGLE_RESTART');
    }
    if (query.has('error')) throw signInError('GOOGLE_DENIED');
    const code = query.get('code');
    if (!code || code.length > 4096 || query.getAll('code').length !== 1) {
      throw signInError('GOOGLE_RESTART');
    }

    const { tokens } = await client.getToken({ code, codeVerifier: verifier });
    const ticket = await client.verifyIdToken({ idToken: tokens.id_token, audience: config.clientId });
    const claims = ticket.getPayload();
    if (claims?.nonce !== nonce || typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 255) {
      throw signInError('GOOGLE_RESTART');
    }

    const email = normalizeEmail(claims.email);
    if (!email?.endsWith('@gmail.com') || claims.email_verified !== true) {
      throw signInError('GOOGLE_EMAIL_UNSUPPORTED');
    }
    return { subject: claims.sub, email };
  }

  return { start, complete };
}

module.exports = { CALLBACK_PATH, TRANSACTION_SECONDS, googleWatchlistConfig, createGoogleWatchlistSignIn };
