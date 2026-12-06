'use strict';
const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync, sign } = require('node:crypto');
const { OAuth2Client } = require('google-auth-library');
const { memoryDb } = require('./fixtures/memory-db');
const { dispatch } = require('./fixtures/dispatch');

const clientId = 'test-client.apps.googleusercontent.com';
const api = '/api/watchlist';
const callback = api + '/google/callback';
const start = api + '/google/start';
const googleEnv = {
  GOOGLE_CLIENT_ID: clientId,
  GOOGLE_CLIENT_SECRET: 'test-secret',
  GOOGLE_REDIRECT_URI: 'https://watchlist.example.test' + callback,
};
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const signingCert = publicKey.export({ type: 'spki', format: 'pem' });
let db;
mock.method(require('../src/mongoClient'), 'getConfigDb', async () => db);
const { createWatchlistHandler } = require('../src/watchlistHttp');
const { createTriggerServer } = require('../dashboard-server');
const { googleWatchlistConfig } = require('../src/watchlistGoogle');

function requestFactory(env) {
  db = memoryDb();
  const server = createTriggerServer({ secret: '', getRunner: assert.fail, watchlist: createWatchlistHandler({ env }) });
  return (url, options = {}) => dispatch(server, { url, ...options });
}

function idToken(claims, tampered) {
  const now = Math.floor(Date.now() / 1000);
  const encode = item => Buffer.from(JSON.stringify(item)).toString('base64url');
  const header = encode({ alg: 'RS256', kid: 'test-key' });
  const payload = encode({
    iss: 'https://accounts.google.com',
    aud: clientId,
    sub: 'google-account-1',
    email: 'alice@gmail.com',
    email_verified: true,
    iat: now,
    exp: now + 600,
    ...claims,
  });
  const signature = sign('sha256', Buffer.from(header + '.' + payload), privateKey).toString('base64url');
  return header + '.' + payload + '.' + (tampered ? 'invalid-signature' : signature);
}

function googleBrowser(t) {
  const request = requestFactory(googleEnv);
  const pending = new Map();
  let index = 0;
  const exchange = t.mock.method(OAuth2Client.prototype, 'getToken', async ({ code, codeVerifier }) => {
    const flow = pending.get(code);
    assert.ok(flow);
    assert.equal(codeVerifier, flow.verifier);
    pending.delete(code);
    return { tokens: { id_token: flow.idToken } };
  });
  t.mock.method(OAuth2Client.prototype, 'getFederatedSignonCertsAsync', async () => ({
    certs: { 'test-key': signingCert }, format: 'PEM',
  }));

  async function begin(claims, tampered) {
    const response = await request(start);
    assert.equal(response.status, 303);
    assert.equal(response.headers['cache-control'], 'no-store');
    const location = new URL(response.headers.location);
    const params = location.searchParams;
    assert.equal(location.origin, 'https://accounts.google.com');
    assert.equal(params.get('client_id'), clientId);
    assert.equal(params.get('redirect_uri'), googleEnv.GOOGLE_REDIRECT_URI);
    assert.equal(params.get('scope'), 'openid email');
    assert.equal(params.get('response_type'), 'code');
    assert.equal(params.get('client_secret'), null);
    const cookie = response.headers['set-cookie'];
    assert.match(cookie, /^__Host-stock-google=.+; Max-Age=600; Path=\/; Secure; HttpOnly; SameSite=Lax$/);
    const header = cookie.split(';')[0];
    const [state, verifier, nonce] = header.slice('__Host-stock-google='.length).split('.');
    assert.equal(params.get('state'), state);
    assert.equal(params.get('nonce'), nonce);
    assert.equal(params.get('code_challenge_method'), 'S256');
    assert.equal(params.get('code_challenge'), createHash('sha256').update(verifier).digest('base64url'));

    const code = 'test-google-code-' + (++index);
    pending.set(code, { verifier, idToken: idToken({ nonce, ...claims }, tampered) });
    return { headers: { cookie: header }, query: new URLSearchParams({ code, state }) };
  }

  function finish({ headers, query }) {
    return request(callback + '?' + query, { headers });
  }

  return { begin, finish, request, exchange };
}

function sessionCookie(response) {
  assert.equal(response.status, 303);
  assert.equal(response.headers.location, '/watchlist');
  const [cleared, session] = response.headers['set-cookie'];
  assert.match(cleared, /^__Host-stock-google=; Max-Age=0;/);
  assert.match(session, /^__Host-stock-session=[\da-f]{64}; Max-Age=86400; Path=\/; Secure; HttpOnly; SameSite=Strict$/);
  return session.split(';')[0];
}

function assertNoSession(response, expected) {
  assert.equal(response.status, 303);
  assert.equal(response.headers.location, '/watchlist?google=' + expected);
  assert.equal(response.headers['set-cookie'].length, 1);
  assert.match(response.headers['set-cookie'][0], /^__Host-stock-google=; Max-Age=0;/);
}

test('Google sign-in stays disabled without settings and validates the callback URI', async () => {
  const request = requestFactory({});
  const page = await request('/watchlist');
  assert.doesNotMatch(page.body, /href="\/api\/watchlist\/google\/start"/);
  assert.equal((await request(start)).status, 404);
  assert.equal((await request(callback)).status, 404);
  assert.throws(() => googleWatchlistConfig({ GOOGLE_CLIENT_ID: clientId }), /GOOGLE_CLIENT_SECRET/);
  for (const uri of ['http://watchlist.example.test' + callback, 'https://watchlist.example.test/wrong',
    googleEnv.GOOGLE_REDIRECT_URI + '?x=1', 'https://name@watchlist.example.test' + callback]) {
    assert.throws(() => googleWatchlistConfig({ ...googleEnv, GOOGLE_REDIRECT_URI: uri }), /GOOGLE_REDIRECT_URI/);
  }
  const local = 'http://localhost:3000' + callback;
  assert.equal(googleWatchlistConfig({ ...googleEnv, GOOGLE_REDIRECT_URI: local }).redirectUri, local);
  assert.throws(() => googleWatchlistConfig({ ...googleEnv, NODE_ENV: 'production', GOOGLE_REDIRECT_URI: local }));
});

test('a verified existing Gmail account keeps its watchlist and can sign out', async t => {
  const browser = googleBrowser(t);
  const users = db.collection('user_watchlists');
  await users.insertOne({ _id: 'alice', email: 'Alice@Gmail.com', active: false, stocks: [{ ticker: 'INFY.NS' }] });
  await users.insertOne({ _id: 'other', email: 'other@gmail.com', active: true, stocks: [] });
  const page = await browser.request('/watchlist');
  assert.match(page.body, /href="\/api\/watchlist\/google\/start"/);
  assert.match(page.body, /alt="Sign in with Google"/);
  const image = await browser.request('/watchlist/google-sign-in.png');
  assert.equal(image.status, 200);
  assert.equal(image.headers['content-type'], 'image/png');
  assert.ok(image.headers['content-length'] > 0);
  assert.equal((await browser.request(start, { method: 'POST' })).status, 405);
  assert.equal((await browser.request(api)).status, 401);

  const cookie = sessionCookie(await browser.finish(await browser.begin({ email: 'ALICE@gmail.com' })));
  const data = await browser.request(api, { headers: { cookie } });
  assert.deepEqual(data.body, { email: 'alice@gmail.com', active: false, stocks: ['INFY.NS'] });
  assert.equal((await users.findOne({ google_sub: 'google-account-1' }))._id, 'alice');

  const logout = await browser.request(api + '/logout', { method: 'POST', body: {}, headers: { cookie } });
  assert.equal(logout.status, 200);
  assert.equal((await browser.request(api, { headers: { cookie } })).status, 401);
});

test('a new Google identity creates one account and its subject is the durable identity', async t => {
  const browser = googleBrowser(t);
  const users = db.collection('user_watchlists');
  const one = await browser.begin({ email: 'new@gmail.com' });
  const two = await browser.begin({ email: 'new@gmail.com' });
  assert.notEqual(one.query.get('state'), two.query.get('state'));
  for (const result of await Promise.all([browser.finish(one), browser.finish(two)])) {
    const cookie = sessionCookie(result);
    assert.deepEqual((await browser.request(api, { headers: { cookie } })).body,
      { email: 'new@gmail.com', active: true, stocks: [] });
  }
  assert.equal((await users.find({ email: 'new@gmail.com' }).toArray()).length, 1);
  const renamed = await browser.begin({ email: 'changed@gmail.com' });
  assertNoSession(await browser.finish(renamed), 'GOOGLE_ACCOUNT_CONFLICT');
  const conflict = await browser.begin({ email: 'new@gmail.com', sub: 'different-google-account' });
  assertNoSession(await browser.finish(conflict), 'GOOGLE_ACCOUNT_CONFLICT');
  assert.equal(await users.findOne({ google_sub: 'different-google-account' }), null);
});

test('callbacks without a matching transaction stop before exchanging a code', async t => {
  const browser = googleBrowser(t);
  const flow = await browser.begin();
  assertNoSession(await browser.finish({ ...flow, headers: {} }), 'GOOGLE_RESTART');
  flow.query.append('state', 'duplicate');
  assertNoSession(await browser.finish(flow), 'GOOGLE_RESTART');
  const denied = await browser.begin();
  denied.query.set('error', 'access_denied');
  assertNoSession(await browser.finish(denied), 'GOOGLE_DENIED');
  assert.equal(browser.exchange.mock.callCount(), 0);
  const page = await browser.request('/watchlist?google=GOOGLE_DENIED');
  assert.match(page.body, /role="alert">Google sign-in was canceled or denied/);
  const injected = await browser.request('/watchlist?google=%3Cscript%3Einjected%3C%2Fscript%3E');
  assert.doesNotMatch(injected.body, /injected/);
});

test('signed identity requirements stop invalid or untrusted Google accounts before signup', async t => {
  const browser = googleBrowser(t);
  const warnings = t.mock.method(console, 'warn', () => {});
  for (const [claims, tampered, reason] of [
    [{}, true, 'GOOGLE_UNAVAILABLE'],
    [{ aud: 'other-client' }, false, 'GOOGLE_UNAVAILABLE'],
    [{ iss: 'https://unexpected.example.test' }, false, 'GOOGLE_UNAVAILABLE'],
    [{ exp: Math.floor(Date.now() / 1000) - 900 }, false, 'GOOGLE_UNAVAILABLE'],
    [{ nonce: 'unbound-nonce' }, false, 'GOOGLE_RESTART'],
    [{ email_verified: false }, false, 'GOOGLE_EMAIL_UNSUPPORTED'],
    [{ email: 'alice@example.test' }, false, 'GOOGLE_EMAIL_UNSUPPORTED'],
  ]) {
    assertNoSession(await browser.finish(await browser.begin(claims, tampered)), reason);
  }
  assert.equal(await db.collection('user_watchlists').findOne({ google_sub: 'google-account-1' }), null);
  assert.equal(warnings.mock.callCount(), 4);
  assert.doesNotMatch(JSON.stringify(warnings.mock.calls.map(call => call.arguments)), /alice|test-secret|invalid-signature/);

  const workspace = await browser.begin({ email: 'alice@company.example', hd: 'company.example' });
  assertNoSession(await browser.finish(workspace), 'GOOGLE_EMAIL_UNSUPPORTED');
});
