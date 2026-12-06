'use strict';
const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { memoryDb } = require('./fixtures/memory-db');
const { dispatch } = require('./fixtures/dispatch');
const axios = require('axios');

let db;
mock.method(require('../src/mongoClient'), 'getConfigDb', async () => db);
mock.method(require('../src/mongoClient'), 'getReportsDb', async () => db);
const { loadUserWatchlist, loadOwnerWatchlist, listActiveUserIds, loadActiveRecipient, editWatchlist: edit } =
  require('../src/watchlist');
const { createWatchlistAuth } = require('../src/watchlistAuth');
const { createWatchlistHandler } = require('../src/watchlistHttp');
const { createTriggerServer } = require('../dashboard-server');
const { main } = require('../src/cli');
const editWatchlist = (userId, action, ticker, companyName, options = {}) =>
  edit(userId, action, ticker, companyName, { verifyTicker: async () => true, ...options });

async function seed() {
  db = memoryDb();
  const users = db.collection('user_watchlists');
  await users.insertOne({ _id: 'alice', email: 'alice@gmail.com', active: true, stocks: [{ ticker: 'ONE.NS' }] });
  await users.insertOne({ _id: 'bob', email: 'bob@gmail.com', active: true, stocks: [{ ticker: 'TWO.NS' }] });
  return users;
}

test('only a verified session can view or edit its own list, and logout revokes the cookie', async t => {
  await seed();
  const lookups = [];
  t.mock.method(axios, 'get', async (url, { params }) => {
    assert.equal(new URL(url).pathname, '/stock');
    lookups.push(params);
    if (params.symbol === 'UNKNOWN') return { data: { error: 'Stock not found' } };
    if (params.symbol === 'THROTTLED') throw { response: { status: 429 } };
    return { data: { companyName: 'New Limited', companyProfile: { exchangeCodeNse: 'NEW', exchangeCodeBse: 500325 } } };
  });
  const server = createTriggerServer({
    secret: 'test-secret-only-01234567890123456789', getRunner: assert.fail,
    watchlist: createWatchlistHandler({ env: {
      INDIAN_API_KEY: 'fake-indian-key', INDIAN_API_MIN_INTERVAL_MS: '0',
    } }),
  });
  const root = '/api/watchlist';
  const request = (path, options = {}) => dispatch(server, { url: root + path, ...options });
  const post = (path, body, cookie) => request(path, {
    method: 'POST', body, headers: cookie ? { cookie } : {},
  });

  const page = await dispatch(server, { url: '/watchlist' });
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.body, /id="code-form"/);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal((await request('')).status, 401);
  assert.equal((await post('/edit', { email: 'alice@gmail.com', action: 'add', ticker: 'BAD.NS' })).status, 401);
  for (const route of ['/code', '/verify']) assert.equal((await post(route, {})).status, 404);
  const auth = createWatchlistAuth();
  const session = await auth.signInWithGoogle({ subject: 'alice', email: 'alice@gmail.com' });
  const cookie = '__Host-stock-session=' + session;
  const view = await request('', { headers: { cookie } });
  assert.equal(view.headers['cache-control'], 'no-store');
  assert.deepEqual(view.body, { email: 'alice@gmail.com', active: true, stocks: ['ONE.NS'] });
  for (const ticker of ['NEW', 'NEW.L', 'NEW US']) {
    const invalid = await post('/edit', { action: 'add', ticker }, cookie);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error, 'INVALID_TICKER');
  }
  assert.deepEqual(lookups, []);
  for (const ticker of ['UNKNOWN.NS', 'NEW.BO', '500325.NS']) {
    const rejected = await post('/edit', { action: 'add', ticker, companyName: 'New Limited' }, cookie);
    assert.equal(rejected.status, 422);
    assert.equal(rejected.body.error, 'TICKER_NOT_VERIFIED');
  }
  assert.deepEqual((await request('', { headers: { cookie } })).body.stocks, ['ONE.NS']);
  const changed = await post('/edit', { userId: 'bob', email: 'bob@gmail.com', action: 'add', ticker: ' new.nse ' }, cookie);
  assert.deepEqual(changed.body.stocks, ['ONE.NS', 'NEW.NS']);
  const bse = await post('/edit', { action: 'add', ticker: '500325.bse' }, cookie);
  assert.deepEqual(bse.body.stocks, ['ONE.NS', 'NEW.NS', '500325.BO']);
  await post('/edit', { action: 'add', ticker: '500325.BO' }, cookie);
  await post('/edit', { action: 'remove', ticker: '500325.BO' }, cookie);
  const throttled = await post('/edit', { action: 'add', ticker: 'THROTTLED.NS' }, cookie);
  assert.equal(throttled.status, 503);
  assert.equal(throttled.body.error, 'TICKER_VERIFICATION_UNAVAILABLE');
  assert.equal((await post('/edit', { action: 'add', ticker: 'ANOTHER.NS' }, cookie)).status, 503);
  assert.deepEqual(lookups.map(({ symbol }) => symbol), ['UNKNOWN', 'NEW', '500325', 'NEW', '500325', 'THROTTLED']);
  assert.deepEqual((await loadUserWatchlist('bob')).companies.map(item => item.stock), ['TWO.NS']);
  assert.equal((await post('/edit', { action: 'pause' }, cookie)).body.active, false);
  assert.equal(await loadActiveRecipient('alice'), null);

  assert.equal((await post('/logout', {}, cookie)).status, 200);
  assert.equal((await request('', { headers: { cookie } })).status, 401);
});

test('legacy email casing reuses the existing watchlist and ambiguous ownership fails closed', async () => {
  const users = await seed();
  await users.updateOne({ _id: 'alice' }, { $set: { email: 'Alice@Gmail.com' } });
  const auth = createWatchlistAuth();
  const token = await auth.signInWithGoogle({ subject: 'alice', email: 'alice@gmail.com' });
  assert.equal(await auth.sessionUser(token), 'alice');
  await users.insertOne({ _id: 'other', email: 'ALICE@gmail.com', active: true, stocks: [] });
  await assert.rejects(auth.signInWithGoogle({ subject: 'other', email: 'alice@gmail.com' }), { code: 'ACCOUNT_CONFLICT' });
});

test('legacy BSE suffix is canonical on load, duplicate check and removal', async () => {
  const users = await seed();
  await users.updateOne({ _id: 'alice' }, { $set: { stocks: [{ ticker: '500000.BSE' }] } });
  const user = await editWatchlist('alice', 'add', '500000.BO', '', { verifyTicker: assert.fail });
  assert.deepEqual(user.companies.map(row => row.stock), ['500000.BO']);
  assert.deepEqual((await editWatchlist('alice', 'remove', '500000.BSE')).companies, []);
  await users.updateOne({ _id: 'alice' }, { $set: { stocks: [{ ticker: '500000.BSE' }, { ticker: 'OTHER.NS' }, { ticker: '500000.BO' }] } });
  const remaining = await editWatchlist('alice', 'remove', '500000.BO');
  assert.deepEqual(remaining.companies.map(row => row.stock), ['OTHER.NS']);
});

test('Google sessions expire after 24 hours', async () => {
  await seed();
  let time = Date.now();
  const auth = createWatchlistAuth({ now: () => time });
  const token = await auth.signInWithGoogle({ subject: 'alice', email: 'alice@gmail.com' });
  time += 86400000;
  assert.equal(await auth.sessionUser(token), null);
});

test('concurrent edits preserve both stock additions and shared validation rejects invalid or duplicate tickers', async () => {
  await seed();
  const verified = [];
  const verifyTicker = async ticker => { verified.push(ticker); return true; };
  await Promise.all([
    editWatchlist('alice', 'add', 'a.ns', 'A Limited', { verifyTicker }),
    editWatchlist('alice', 'add', 'b.ns', undefined, { verifyTicker }),
  ]);
  await editWatchlist('alice', 'add', ' A.NS ', undefined, { verifyTicker });
  assert.deepEqual(verified.sort(), ['A.NS', 'B.NS']);
  await assert.rejects(editWatchlist('alice', 'add', 'not a ticker'), { code: 'INVALID_TICKER' });
  const current = await loadUserWatchlist('alice');
  assert.deepEqual(current.companies.map(row => row.stock).sort(), ['A.NS', 'B.NS', 'ONE.NS']);
  assert.equal(current.companies.find(row => row.stock === 'A.NS').simple, 'A Limited');
  assert.equal(await loadActiveRecipient('alice'), 'alice@gmail.com');
  await editWatchlist('alice', 'pause');
  assert.deepEqual(await listActiveUserIds(), ['bob']);
  await editWatchlist('alice', 'resume');
  assert.deepEqual(await listActiveUserIds(), ['alice', 'bob']);
});

function setOwnerId(t, value) {
  const previous = process.env.OWNER_USER_ID;
  if (value === undefined) delete process.env.OWNER_USER_ID;
  else process.env.OWNER_USER_ID = value;
  t.after(() => {
    if (previous === undefined) delete process.env.OWNER_USER_ID;
    else process.env.OWNER_USER_ID = previous;
  });
}

test('new sign-ins reuse the MongoDB account ID for sessions, scheduling and delivery', async t => {
  const users = await seed();
  let time = Date.parse('2026-11-20T00:00:00Z');
  const auth = createWatchlistAuth();
  const email = 'new@gmail.com';
  async function signIn() {
    return auth.sessionUser(await auth.signInWithGoogle({ email, subject: 'new' }));
  }
  const userId = await signIn();
  const account = await users.findOne({ email });
  assert.ok(account._id instanceof require('mongodb').ObjectId);
  assert.equal(userId, account._id.toHexString());
  time += 60_000;
  assert.equal(await signIn(), userId);
  assert.ok((await listActiveUserIds()).includes(userId));
  await editWatchlist(userId, 'add', 'NEW.NS');
  assert.equal(await loadActiveRecipient(userId), email);
  setOwnerId(t, userId);
  assert.equal((await loadOwnerWatchlist()).userId, userId);
  await editWatchlist(userId, 'pause');
  assert.equal(await loadActiveRecipient(userId), null);
  assert.equal((await listActiveUserIds()).includes(userId), false);
});

test('legacy hexadecimal string account IDs remain reachable without ObjectId coercion', async t => {
  const users = await seed();
  const id = '0123456789abcdef01234567';
  await users.insertOne({ _id: id, email: 'legacy@gmail.com', active: true, stocks: [{ ticker: 'OLD.NS', query: 'unused' }] });
  const auth = createWatchlistAuth();
  const userId = await auth.sessionUser(await auth.signInWithGoogle({ email: 'legacy@gmail.com', subject: 'legacy' }));
  assert.equal(userId, 'string:' + id);
  assert.equal((await loadUserWatchlist(userId)).email, 'legacy@gmail.com');
  assert.equal(await loadUserWatchlist(id), null);
  assert.ok((await listActiveUserIds()).includes(userId));
  assert.equal(await loadActiveRecipient(userId), 'legacy@gmail.com');
  await editWatchlist(userId, 'add', 'EXTRA.NS');
  const stored = await users.findOne({ _id: id });
  assert.deepEqual(stored.stocks.map(stock => stock.ticker), ['OLD.NS', 'EXTRA.NS']);
  assert.equal(stored.stocks[0].query, 'unused');
  assert.equal(Object.hasOwn((await loadUserWatchlist(userId)).companies[0], 'query'), false);
  setOwnerId(t, userId);
  assert.equal((await loadOwnerWatchlist()).userId, userId);
});

test('colliding ObjectId and string IDs keep sessions, edits, scheduling and recipients separate', async () => {
  const users = await seed();
  const { ObjectId } = require('mongodb');
  const hex = '0123456789abcdef01234567';
  const accounts = [
    { _id: new ObjectId(hex), userId: hex, email: 'object@gmail.com', ticker: 'OBJECT.NS' },
    { _id: hex, userId: 'string:' + hex, email: 'string@gmail.com', ticker: 'STRING.NS' },
    { _id: 'string:' + hex, userId: 'string:string:' + hex, email: 'prefix@gmail.com', ticker: 'PREFIX.NS' },
  ];
  const auth = createWatchlistAuth();
  for (const account of accounts) {
    await users.insertOne({ _id: account._id, email: account.email, active: true, stocks: [] });
  }
  const scheduled = await listActiveUserIds();
  assert.equal(new Set(scheduled).size, scheduled.length);
  for (const account of accounts) {
    const token = await auth.signInWithGoogle({ email: account.email, subject: account.userId });
    const userId = await auth.sessionUser(token);
    assert.equal(userId, account.userId);
    assert.equal((await loadUserWatchlist(userId)).email, account.email);
    assert.ok(scheduled.includes(userId));
    await editWatchlist(userId, 'add', account.ticker);
    assert.equal(await loadActiveRecipient(userId), account.email);
  }
  for (const account of accounts) {
    assert.deepEqual((await users.findOne({ _id: account._id })).stocks, [{ ticker: account.ticker }]);
  }
});

test('sessions issued before typed account IDs require a fresh sign-in', async () => {
  await seed();
  const { createHash } = require('node:crypto');
  const token = 'a'.repeat(64);
  const key = 'session:' + createHash('sha256').update(token).digest('hex');
  await db.collection('watchlist_auth').insertOne({ _id: key, userId: '0123456789abcdef01234567',
    expires_at: new Date(Date.now() + 60_000) });
  const auth = createWatchlistAuth();
  assert.equal(await auth.sessionUser(token), null);
  await auth.signOut(token);
  assert.equal(await db.collection('watchlist_auth').findOne({ _id: key }), null);
});

test('CLI help and invalid commands do not load the watchlist or start a report', async t => {
  db = new Proxy({}, { get: () => assert.fail('CLI should not read MongoDB') });
  const log = t.mock.method(console, 'log', () => {});
  const execute = assert.fail;
  await main([], { execute });
  await main(['--help'], { execute });
  assert.match(log.mock.calls[0].arguments[0], /--now.*--dry-run.*--now --test/);
  for (const args of [['watchlist', 'add', 'NEW.NS'], ['--test'], ['--dry-run', '--test']]) {
    await assert.rejects(main(args, { execute }), /Usage:/);
  }
});

test('CLI report modes read the configured web account and never edit it', async t => {
  const users = await seed();
  await users.insertOne({ _id: 'owner', email: 'legacy@gmail.com', active: true, stocks: [{ ticker: 'OLD.NS' }] });
  setOwnerId(t, 'alice');
  t.mock.method(console, 'log', () => {});
  t.mock.method(fs, 'mkdirSync', () => {});
  const archived = t.mock.method(fs, 'writeFileSync', () => {});
  t.mock.method(users, 'findOneAndUpdate', assert.fail);
  t.mock.method(users, 'updateOne', assert.fail);
  const executions = [];
  async function execute(user, options) {
    assert.equal(user.userId, 'alice');
    assert.deepEqual(user.companies.map(row => row.stock), ['ONE.NS']);
    executions.push(options);
    return { status: 'APPROVED', date: '2026-11-20', reportHtml: '<p>report</p>',
      delivery: { status: options.dryRun ? 'DRY_RUN' : 'SENT' } };
  }
  await main(['--now'], { execute });
  await main(['--dry-run'], { execute });
  await main(['--now', '--test'], { execute });
  assert.deepEqual(executions.slice(0, 2), [
    { dryRun: false, testRunId: null, emailEnabled: true },
    { dryRun: true, testRunId: null, emailEnabled: false },
  ]);
  const testRun = executions[2];
  assert.equal(testRun.emailEnabled, true);
  assert.equal(testRun.dryRun, false);
  assert.match(testRun.testRunId, /^[a-f\d-]{36}$/);
  assert.equal(archived.mock.callCount(), 6);
  assert.match(archived.mock.calls[2].arguments[0], /_preview\.html$/);
  assert.ok(archived.mock.calls[4].arguments[0].endsWith('_test_' + testRun.testRunId + '.html'));
});

test('owner lookup supports the existing owner record and explains missing web account setup', async t => {
  const users = await seed();
  setOwnerId(t, undefined);
  await assert.rejects(loadOwnerWatchlist(), { code: 'OWNER_NOT_FOUND' });
  await users.insertOne({ _id: 'owner', email: 'legacy@gmail.com', active: true, stocks: [] });
  assert.equal((await loadOwnerWatchlist()).userId, 'owner');
});
