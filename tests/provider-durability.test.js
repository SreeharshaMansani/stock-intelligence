'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { memoryDb } = require('./fixtures/memory-db');
const { fetchIndianCompany, priceEvidence, verifyIndianTicker, createIndianBudget } = require('../src/indianApi');
const { createRequestBudget } = require('../src/requestBudget');
const { createMongoStateStore, createMemoryStateStore } = require('../src/runtimeState');
const { generateReport } = require('../src/llm');
const { createGmailTransport } = require('../src/email');
const { processStock } = require('../src/stock');
const { selectCompanyNews } = require('../src/newsEvidence');

const env = { INDIAN_API_KEY: 'fake-api-key' };
const now = Date.parse('2026-11-20T12:00:00Z');
const sessions = [14, 15, 16, 17, 18, 19].map((day, index) => ['2026-11-' + day, 100 + index * 2]);
const series = (label, values) => ({ metric: 'Price', label, meta: { is_weekly: false }, values });

test('missing closes never compress the daily or five-session return window', () => {
  const price = values => priceEvidence({ datasets: [series('Price on NSE', values)] }, now);
  const before = ['2026-11-16', 100], after = ['2026-11-18', 120];
  for (const middle of [[], [['2026-11-17', null]], [['2026-11-17', 'bad']]]) {
    const quote = price([before, ...middle, after]);
    assert.equal(quote.price, 120);
    assert.equal(quote.daily_change_pct, null);
  }
  assert.equal(price([before, ['2026-11-17', null]]), null);
  assert.equal(price([['2026-11-13', 80], before]).daily_change_pct, 25);
  const gap = sessions.map(row => [...row]);
  gap[2][1] = 0;
  assert.equal(price(gap).five_session_change_pct, null);
  assert.equal(price(gap).daily_change_pct, 1.85);
});

test('explicit HTTP lookup misses allow one name fallback and bad news links stay isolated', async () => {
  const requests = [];
  const http = { async get(url, { params }) {
    requests.push(params);
    if (params.name === 'DEMO') throw { response: { status: 404, data: { error: 'Stock not found' } } };
    if (url.endsWith('/stock')) return { data: { companyName: 'Demo Ltd', companyProfile: { exchangeCodeNse: ' demo ' },
      recentNews: [{ url: '/\\[bad', headline: 'Demo announcement', date: '2026-11-19' },
        { url: '/story', headline: 'Demo update', date: '2026-11-19' }] } };
    return { data: { datasets: [series('Price on NSE', sessions)] } };
  } };
  const store = createMemoryStateStore();
  assert.equal(await verifyIndianTicker('DEMO.NS', { http, env, store }), true);
  const result = await fetchIndianCompany({ stock: 'DEMO.NS', simple: 'Demo Ltd' },
    { http, env, now, budget: createRequestBudget({ limit: 4 }) });
  assert.deepEqual(requests.map(r => r.name || r.symbol || r.stock_name), ['DEMO', 'DEMO', 'Demo Ltd', 'DEMO', 'DEMO']);
  assert.equal(result.trading.price, 110);
  assert.deepEqual(result.articles.map(item => item.title), ['Demo update']);
});

test('30-second spacing works and web verification respects scheduled report cooldowns in both directions', async () => {
  let time = 0;
  const clock = () => time;
  const store = createMemoryStateStore({ now: clock });
  const settings = { ...env, INDIAN_API_MIN_INTERVAL_MS: '30000' };
  const budget = () => createIndianBudget({ env: settings, store, now: clock, limit: 3, sleep: async ms => { time += ms; } });
  const starts = [];
  const limited = () => { throw { response: { status: 429, headers: { 'retry-after': '100' } } }; };
  const report = budget();
  await report.run(async () => starts.push(time));
  await report.run(async () => starts.push(time));
  assert.deepEqual(starts, [0, 30000]);
  await assert.rejects(report.run(limited), { code: 'PROVIDER_RATE_LIMIT' });
  let calls = 0;
  const verify = () => verifyIndianTicker('DEMO.NS', { env: settings, store, now: clock,
    http: { get: async () => { calls++; limited(); } } });
  await assert.rejects(verify(), { code: 'TICKER_VERIFICATION_UNAVAILABLE' });
  assert.equal(calls, 0);
  time += 100000;
  await assert.rejects(verify(), { code: 'TICKER_VERIFICATION_UNAVAILABLE' });
  assert.equal(calls, 1);
  await assert.rejects(budget().run(assert.fail), { code: 'PROVIDER_COOLDOWN' });
});

function marketProvider(data) {
  const requests = [];
  const http = { async get(url, options) {
    const endpoint = new URL(url).pathname;
    requests.push({ endpoint, params: options.params, signal: options.signal });
    if (endpoint === '/stock') return { data };
    if (endpoint === '/historical_data') {
      return { data: { datasets: [series('Price on BSE', [['2026-11-19', 999]]), series('Price on NSE', sessions)] } };
    }
    if (endpoint === '/historical_stats') return { data: {} };
    assert.fail('Unexpected provider route: ' + endpoint);
  } };
  return { requests, http };
}

test('BSE reports use only the BSE quote while NSE history provides session returns', async () => {
  const provider = marketProvider({
    companyName: 'Demo Limited',
    companyProfile: { exchangeCodeNse: 'DEMO', exchangeCodeBse: '500000' },
    currentPrice: { BSE: '119', NSE: '120' },
    recentNews: [null],
    financials: [null, { Type: 'Annual', EndDate: '2026-03-31', stockFinancialMap: { INC: 'invalid' } }],
  });
  const signal = new AbortController().signal;
  const bse = await fetchIndianCompany({ stock: '500000.BO' }, { ...provider, env, now, signal });
  assert.equal(bse.trading.price, 119);
  assert.equal(bse.trading.source, 'IndianAPI BSE quote');
  assert.equal(bse.trading.session_status, 'QUOTE_TIMESTAMP_UNVERIFIED');
  assert.equal(bse.trading.daily_change_pct, null);
  assert.equal(bse.trading.five_session_change_pct, null);
  assert.equal(provider.requests.some(row => row.endpoint === '/historical_data'), false);

  const nse = await fetchIndianCompany({ stock: 'DEMO.NS' }, { ...provider, env, now, signal });
  assert.equal(nse.trading.price, 110);
  assert.equal(nse.trading.session, '2026-11-19');
  assert.equal(nse.trading.daily_change_pct, 1.85);
  assert.equal(nse.trading.five_session_change_pct, 10);
  assert.ok(provider.requests.every(row => row.signal === signal));
});

test('ETF snapshots retain the timestamp warning and a missing company identity cannot supply evidence', async () => {
  const verified = marketProvider({ companyName: 'Demo Exchange Traded Fund', currentPrice: { NSE: 52 } });
  const etf = await fetchIndianCompany({ stock: 'DEMO.NS', simple: 'Demo ETF' }, { ...verified, env, now });
  assert.equal(etf.instrument_type, 'ETF');
  assert.equal(etf.financials.status, 'NOT_APPLICABLE');
  assert.equal(etf.trading.session_status, 'QUOTE_TIMESTAMP_UNVERIFIED');
  assert.equal(etf.trading.price, 52);
  assert.equal(etf.trading.daily_change_pct, null);
  assert.deepEqual(verified.requests.map(row => row.endpoint), ['/stock']);

  const anonymous = marketProvider({ currentPrice: { NSE: 52 } });
  const rejected = await fetchIndianCompany({ stock: 'OTHER.NS', simple: 'Ltd' }, { ...anonymous, env, now });
  assert.equal(rejected.diagnostic_code, 'IDENTITY_MISMATCH');
  assert.equal(rejected.trading, null);
});

test('invalid source dates do not become price sessions, financial facts or corporate actions', async () => {
  const dates = [
    ['2026-02-28', 100], ['2026-02-30', 999], ['2026-03-02', 110],
  ];
  const march = Date.parse('2026-03-06T12:00:00Z');
  const trading = priceEvidence({ datasets: [null, series('Price on NSE', dates)] }, march);
  assert.equal(trading.session, '2026-03-02');
  assert.equal(trading.price, 110);
  assert.equal(trading.daily_change_pct, 10);
  const provider = marketProvider({
    companyName: 'Demo', companyProfile: { exchangeCodeNse: 'DEMO' },
    financials: [{ Type: 'Annual', EndDate: '2026-02-30', stockFinancialMap: { INC: [{ key: 'NetIncome', value: 5 }] } }],
    stockCorporateActionData: { boardMeetings: [{ boardMeetDate: '2026-04-31' }, { boardMeetDate: '2026-04-30' }] },
  });
  const stock = await fetchIndianCompany({ stock: 'DEMO.NS' }, { ...provider, env, now: march });
  assert.deepEqual(stock.financials.facts, []);
  assert.deepEqual(stock.events.map(row => row.date), ['2026-04-30']);
});

test('impossible news dates are excluded instead of normalized into the freshness window', () => {
  const config = { stock: 'DEMO.NS', simple: 'Demo' };
  const article = (title, date) => ({ title, published_at: date, source: 'Example', link: 'https://example.test/news' });
  const news = selectCompanyNews([
    article('Demo invalid report', '2026-02-30T12:00:00Z'),
    article('Demo valid report', '2026-03-02T12:00:00Z'),
  ], config, Date.parse('2026-03-03T12:00:00Z'));
  assert.deepEqual(news.map(row => row.title), ['Demo valid report']);
  const leapDay = selectCompanyNews([
    article('Demo leap-day report', '2024-02-29T12:00:00Z'),
  ], config, Date.parse('2024-03-01T12:00:00Z'));
  assert.equal(leapDay.length, 1);
});

test('a failed company collection reports each diagnostic only once', async t => {
  t.mock.method(console, 'log', () => {});
  const stock = await processStock({ stock: 'DEMO.NS' }, { env: {} });
  assert.equal(stock.trading.price, null);
  assert.deepEqual(stock.company_news, []);
  assert.equal(stock.quality_gate.warnings.filter(warning => warning === 'IndianAPI key not configured').length, 1);
});

test('pacing and Retry-After are shared across user budgets for the same provider', async () => {
  let time = 0;
  const clock = () => time;
  const store = createMemoryStateStore({ now: clock });
  const budget = (identity, extra = {}) => createRequestBudget({
    limit: 3, minIntervalMs: 1000, now: clock, cooldown: { store, identity },
    sleep: async ms => { time += ms; }, ...extra,
  });
  const starts = [];
  await budget('shared-name').run(async () => starts.push(time));
  await budget('shared-name').run(async () => starts.push(time));
  assert.deepEqual(starts, [0, 1000]);

  const blocked = budget('limited');
  await assert.rejects(blocked.run(async () => {
    throw Object.assign(new Error('private transport detail'), { response: { status: 429, headers: { 'retry-after': '120' } } });
  }), error => error.code === 'PROVIDER_RATE_LIMIT' && error.retryAt === 121000 && !error.message.includes('private'));
  assert.equal(blocked.retryAt, 121000);
  await assert.rejects(budget('limited').run(assert.fail), { code: 'PROVIDER_COOLDOWN', retryAt: 121000 });
  time = 121000;
  assert.equal(await budget('limited').run(async () => 'ready'), 'ready');

  const startsAfterLimit = [];
  await budget('groq', { maxWaitMs: 60000 }).run(async () => {
    startsAfterLimit.push(time);
    if (startsAfterLimit.length === 1) {
      throw Object.assign(new Error('Rate-limited'), { response: { status: 429, headers: { 'retry-after': '43' } } });
    }
  });
  assert.deepEqual(startsAfterLimit, [121000, 164000]);
});

test('durable state respects expiry and keeps a lease owned by the successful claimant', async () => {
  let time = 0;
  const db = memoryDb();
  const state = await createMongoStateStore({ db, now: () => time });
  await state.set('checkpoint', { saved: true }, 1000);
  assert.deepEqual(await state.get('checkpoint'), { saved: true });
  assert.equal(await state.claim('pipeline:lease', 'alice', 500), true);
  assert.equal(await state.claim('pipeline:lease', 'bob', 500), false);
  await state.release('pipeline:lease', 'bob');
  assert.deepEqual(await state.get('pipeline:lease'), { owner: 'alice' });
  time = 500;
  assert.equal(await state.claim('pipeline:lease', 'bob', 500), true);
  await state.release('pipeline:lease', 'alice');
  assert.deepEqual(await state.get('pipeline:lease'), { owner: 'bob' });
  time = 1000;
  assert.equal(await state.get('checkpoint'), null);
  assert.ok(await db.collection('pipeline_state').findOne({ _id: 'checkpoint' }));
});

test('LLM transport validates input before network work and uses the reviewer model and cancellation signal', async () => {
  const llmEnv = { LLM_BASE_URL: 'https://models.example.test/v1', LLM_API_KEY: 'writer-key', LLM_MODEL: 'writer',
    REVIEW_LLM_MODEL: 'reviewer', REVIEW_LLM_API_KEY: 'review-key', LLM_MAX_INPUT_CHARS: '16' };
  await assert.rejects(generateReport('x'.repeat(17), { env: llmEnv, http: { post: assert.fail } }), { code: 'INPUT_LIMIT' });
  const signal = new AbortController().signal;
  const response = await generateReport('Review this', {
    env: llmEnv, role: 'review', signal,
    http: { async post(url, payload, options) {
      assert.equal(url, 'https://models.example.test/v1/chat/completions');
      assert.equal(payload.model, 'reviewer');
      assert.equal(options.headers.Authorization, 'Bearer review-key');
      assert.equal(options.signal, signal);
      return { data: { choices: [{ finish_reason: 'stop', message: { content: '{"companies":[]}' } }] } };
    } },
  });
  assert.equal(response, '{"companies":[]}');
});

test('Gmail sends one MIME report and sanitizes provider errors', async () => {
  const env = { GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret', GMAIL_REFRESH_TOKEN: 'refresh' };
  const client = { setCredentials() {}, async getAccessToken() { return { token: 'token' }; } };
  const message = { to: 'a@gmail.com', subject: 'Daily', html: '<p>Report</p>' };
  const http = { async post(url, { raw }) {
    assert.equal(new URL(url).hostname, 'gmail.googleapis.com');
    const mime = Buffer.from(raw, 'base64url').toString();
    assert.ok(mime.startsWith('To: a@gmail.com'));
    assert.ok(mime.includes(Buffer.from(message.html).toString('base64')));
    return { data: { id: 'receipt' } };
  } };
  const send = createGmailTransport(env, { client, http });
  assert.equal(await send(message), 'receipt');
  http.post = async () => { throw Error('private'); };
  await assert.rejects(send(message), { code: 'EMAIL_UNCONFIRMED', message: 'Gmail did not confirm report delivery' });
});
