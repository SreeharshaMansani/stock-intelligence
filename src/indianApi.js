'use strict';
const axios = require('axios');
const { randomUUID } = require('node:crypto');
const { createRequestBudget, positiveInteger } = require('./requestBudget');
const { createMongoStateStore, stableHash } = require('./runtimeState');
const { selectCompanyNews, safeUrl, plainText } = require('./newsEvidence');
const HOSTS = new Set(['https://stock.indianapi.in', 'https://dev.indianapi.in', 'https://analyst.indianapi.in', 'https://pro.indianapi.in']);
function indianApiBaseUrl(value) {
  const base = (value || 'https://stock.indianapi.in').replace(/\/+$/, '');
  return HOSTS.has(base) ? base : null;
}
const nameKey = s => String(s || '').toLowerCase().replace(/\betf\b/g, 'exchange traded fund').replace(/\b(limited|ltd)\b/g, '').replace(/[^a-z0-9]/g, '');
const isEtf = data => /\betf\b|\bexchange traded fund\b/i.test(data.companyName || '');
const numeric = v => (typeof v === 'number' || (typeof v === 'string' && /^-?\d+(?:\.\d+)?$/.test(v.trim()))) && Number.isFinite(Number(v)) ? Number(v) : null;
function isCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}
const METRICS = { INC: ['TotalRevenue', 'NetIncome', 'OperatingIncome'], BAL: ['TotalDebt', 'TotalEquity', 'TotalAssets'], CAS: ['CashfromOperatingActivities', 'CapitalExpenditures'] };
const stockSymbol = ticker => ticker.replace(/\.(NS|BO)$/i, '');
function exchangeCode(data, exchange) {
  const code = exchange === 'BSE' ? data.companyProfile?.exchangeCodeBse : data.companyProfile?.exchangeCodeNse;
  return typeof code === 'string' || typeof code === 'number' ? String(code).trim().toUpperCase() : '';
}

function identityMatches(data, config) {
  const symbol = stockSymbol(config.stock).toUpperCase();
  const code = exchangeCode(data, config.stock.endsWith('.BO') ? 'BSE' : 'NSE');
  if (code) return code === symbol;
  const name = nameKey(data.companyName);
  return Boolean(name) && [config.simple, ...(config.aliases || [])].some(alias => nameKey(alias) === name);
}

async function getIndianData(http, base, route, params, apiKey, { signal, timeout = 20000 } = {}) {
  try {
    const response = await http.get(base + route, { params, headers: { 'X-Api-Key': apiKey },
      signal, maxRedirects: 0, timeout, maxContentLength: 3000000 });
    return response.data;
  } catch (error) {
    // Recognize an explicit miss before the request budget sanitizes response bodies.
    if (route === '/stock' && error.response?.status === 404 && error.response.data?.error === 'Stock not found') {
      return { error: 'Stock not found' };
    }
    throw error;
  }
}

function createIndianBudget({ env, store, limit, now = Date.now, deadline, signal, sleep }) {
  const interval = env.INDIAN_API_MIN_INTERVAL_MS;
  const minIntervalMs = interval === '0' || interval === 0 ? 0 : positiveInteger(interval, 1000, 30000);
  const identity = { service: 'IndianAPI', host: indianApiBaseUrl(env.INDIAN_API_BASE_URL),
    credential: stableHash(env.INDIAN_API_KEY || '') };
  const budget = createRequestBudget({ limit, minIntervalMs, maxWaitMs: Math.max(15000, minIntervalMs),
    deadline, now, signal, sleep, cooldown: { store, identity } });
  const key = 'indian-request:' + stableHash(identity);
  // Serialize the cooldown read and request across web edits and report processes.
  return {
    get used() { return budget.used; },
    get retryAt() { return budget.retryAt; },
    async run(operation) {
      const owner = randomUUID();
      if (!await store.claim(key, owner, 180000)) {
        throw Object.assign(new Error('IndianAPI is busy'), { code: 'REQUEST_DEFERRED' });
      }
      try { return await budget.run(operation); }
      finally { await store.release(key, owner); }
    },
  };
}

async function verifyIndianTicker(ticker, { http = axios, env = process.env, store, now = Date.now } = {}) {
  const unavailable = () => Object.assign(new Error('Stock verification is temporarily unavailable. Try again shortly.'),
    { code: 'TICKER_VERIFICATION_UNAVAILABLE' });
  const base = indianApiBaseUrl(env.INDIAN_API_BASE_URL);
  if (!base || !env.INDIAN_API_KEY) throw unavailable();

  const symbol = stockSymbol(ticker).toUpperCase();
  let data;
  try {
    const budget = createIndianBudget({ env, store: store || await createMongoStateStore(), limit: 1, now });
    data = await budget.run(() => getIndianData(http, base, '/stock', { symbol }, env.INDIAN_API_KEY, { timeout: 10000 }));
  } catch {
    throw unavailable();
  }
  if (data?.error === 'Stock not found') return false;
  if (data?.error || typeof data?.companyName !== 'string' || !data.companyName.trim()) throw unavailable();
  return exchangeCode(data, ticker.endsWith('.BO') ? 'BSE' : 'NSE') === symbol;
}
function financialEvidence(data, config, ratios = {}, now = Date.now()) {
  const facts = [], warnings = [];
  const link = 'https://indianapi.in/documentation/indian-stock-market';
  const add = (text, unit, period, metric, value) => facts.push({ evidence_id: `${config.stock}:F${facts.length + 1}`,
    company_id: config.stock, source: 'IndianAPI', link, text, unit, period, metric, value });
  const periods = (Array.isArray(data.financials) ? data.financials : [])
    .filter(p => p?.Type === 'Annual' && isCalendarDate(p.EndDate) && Date.parse(p.EndDate) <= now)
    .sort((a,b) => b.EndDate.localeCompare(a.EndDate)).slice(0, 2);
  for (const p of periods) {
    if (p.StatementDate && p.StatementDate !== p.EndDate) warnings.push(`Provider StatementDate differs from EndDate for ${p.EndDate}; use EndDate as the reported period, not a filing date.`);
    if (now - Date.parse(p.EndDate) > 550 * 86400000) { warnings.push(`Stale annual period ${p.EndDate} excluded.`); continue; }
    for (const [section, keys] of Object.entries(METRICS)) {
      const metrics = p.stockFinancialMap?.[section];
      if (!Array.isArray(metrics)) continue;
      for (const key of keys) {
        const entries = metrics.filter(v => v?.key === key);
        if (entries.length !== 1) continue;
        const value = numeric(entries[0].value);
        if (value === null) continue;
        add(`Annual period ending ${p.EndDate}: ${key} = ${value} (provider units unspecified; do not label as rupees, crore, lakh or a percentage).`, 'UNSPECIFIED', p.EndDate, key, value);
      }
    }
  }
  // Only explicitly named ratios; never import peer metrics or analyst targets.
  for (const metric of ['ROCE %', 'ROE %', 'Debt to Equity', 'Debt / Equity']) {
    const values = ratios?.[metric];
    if (!values || typeof values !== 'object' || Array.isArray(values)) continue;
    const entries = Object.entries(values).filter(([period,v]) => /^[A-Z][a-z]{2} \d{4}$/.test(period) && Number.isFinite(Date.parse(`01 ${period}`)) && Date.parse(`01 ${period}`) <= now && now - Date.parse(`01 ${period}`) < 950 * 86400000 && numeric(v) !== null)
      .sort((a,b) => Date.parse(`01 ${b[0]}`)-Date.parse(`01 ${a[0]}`)).slice(0,2);
    for (const [period,value] of entries) add(`${metric} for ${period}: ${numeric(value)}${metric.endsWith('%') ? '%' : ' times'}.`, metric.endsWith('%') ? '%' : 'times', period, metric, numeric(value));
  }
  return { status: facts.length ? 'AVAILABLE' : 'UNAVAILABLE', source: 'IndianAPI', facts, warnings,
    collected_at: new Date(now).toISOString() };
}
function newsCandidates(data) {
  return (Array.isArray(data.recentNews) ? data.recentNews : []).slice(0, 30).flatMap(item => {
    const raw = item?.url;
    // This verified response uses Livemint-relative article paths.
    if (typeof raw !== 'string' || raw.includes('\\') || raw.startsWith('//')) return [];
    const link = raw.startsWith('/') ? URL.parse(raw, 'https://www.livemint.com')?.href : raw;
    if (!safeUrl(link) || typeof item.headline !== 'string') return [];
    return [{ title: plainText(item.headline), summary: typeof item.summary === 'string' ? plainText(item.summary).slice(0, 1000) : '',
      source: new URL(link).hostname.replace(/^www\./, ''),
      published_at: item.lastPublishedDate || item.date || null, link }];
  });
}
function upcomingEvents(data, config, now = Date.now()) {
  const actions = data.stockCorporateActionData || {};
  const today = new Date(now).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const latest = new Date(now + 90 * 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const found = [], seen = new Set();
  const add = (items, field, label) => {
    for (const item of Array.isArray(items) ? items : []) {
      const date = item?.[field];
      if (!isCalendarDate(date) || date < today || date > latest ||
        (item.companyName && nameKey(item.companyName) !== nameKey(data.companyName)) ||
        (item.dateOfAnnouncement && /^\d{4}-\d{2}-\d{2}$/.test(item.dateOfAnnouncement) && item.dateOfAnnouncement > today)) continue;
      const purpose = typeof item.purpose === 'string' ? item.purpose.trim().slice(0, 90) : '';
      const detail = purpose ? `${label}: ${purpose}` : label;
      const key = `${date}:${detail}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ date, label: detail, text: `${detail} on ${date}.` });
    }
  };
  add(actions.boardMeetings, 'boardMeetDate', 'Board meeting');
  add(actions.annualGeneralMeeting, 'agmDate', 'Annual general meeting');
  add(actions.dividend, 'xdDate', 'Dividend ex-date');
  add(actions.dividend, 'recordDate', 'Dividend record date');
  return found.sort((a, b) => a.date.localeCompare(b.date)).slice(0, 3).map((item, index) => ({
    ...item, event_id: `${config.stock}:E${index + 1}`, company_id: config.stock,
    source: 'IndianAPI corporate actions', link: 'https://indianapi.in/documentation/indian-stock-market',
  }));
}
function priceEvidence(data, now = Date.now()) {
  const dataset = Array.isArray(data?.datasets)
    ? data.datasets.find(item => item?.metric === 'Price' && !/\bBSE\b/i.test(item.label || '')) : null;
  if (!dataset || dataset.meta?.is_weekly !== false || !Array.isArray(dataset.values)) return null;
  const byDate = new Map();
  for (const point of dataset.values) {
    if (!Array.isArray(point) || !isCalendarDate(point[0])) continue;
    const close = numeric(point[1]);
    if (Date.parse(point[0]) <= now) byDate.set(point[0], close > 0 ? close : null);
  }
  const bars = [...byDate].sort((a, b) => a[0].localeCompare(b[0])).slice(-6);
  if (!bars.length || bars.at(-1)[1] == null) return null;
  const price = bars.at(-1)[1];
  const change = sessions => {
    const window = bars.slice(-sessions - 1);
    if (window.length !== sessions + 1 || window.some(([, close]) => close == null)) return null;
    // Without an exchange calendar an omitted weekday could be a missing close.
    for (let i = 1; i < window.length; i++) {
      const next = Date.parse(window[i][0]);
      for (let day = Date.parse(window[i - 1][0]) + 86400000; day < next; day += 86400000) {
        if (![0, 6].includes(new Date(day).getUTCDay())) return null;
      }
    }
    return Number(((price / window[0][1] - 1) * 100).toFixed(2));
  };
  return { source: 'IndianAPI historical daily price', session: bars.at(-1)[0],
    session_status: 'LATEST_AVAILABLE', price,
    daily_change_pct: change(1), five_session_change_pct: change(5) };
}
async function fetchIndianCompany(config, { http = axios, env = process.env, select = selectCompanyNews,
  now = Date.now(), budget, signal } = {}) {
  const unavailable = (diagnostic, diagnostic_code = 'PROVIDER_ERROR') => ({ articles: [], events: [], diagnostic, diagnostic_code, trading: null,
    financials: { status: 'UNAVAILABLE', source: 'IndianAPI', facts: [], warnings: [diagnostic] } });
  if (!env.INDIAN_API_KEY) return unavailable('IndianAPI key not configured');
  const base = indianApiBaseUrl(env.INDIAN_API_BASE_URL);
  if (!base) return unavailable('IndianAPI host is not an approved provider host');
  const get = (route, params) => {
    const request = () => getIndianData(http, base, route, params, env.INDIAN_API_KEY, { signal });
    return budget ? budget.run(request) : request();
  };
  try {
    const ticker = stockSymbol(config.stock);
    let data = await get('/stock', { name: ticker });
    // Retry a name only on an explicit lookup miss, never on auth errors or a mismatched company.
    if (data?.error === 'Stock not found' && config.simple && config.simple !== ticker) {
      data = await get('/stock', { name: config.simple });
    }
    if (data?.error) return unavailable('IndianAPI stock lookup failed', 'LOOKUP_FAILED');
    if (!data || !identityMatches(data, config)) return unavailable('IndianAPI company identity mismatch; data excluded', 'IDENTITY_MISMATCH');
    const etf = isEtf(data);
    const exchange = /\.BO$/i.test(config.stock) ? 'BSE' : 'NSE';
    let ratios = {}, ratioWarning = null;
    // Confirmed company symbol from this response, not a second fuzzy name lookup.
    const symbol = exchangeCode(data, 'NSE');
    let trading = null, priceWarning = null;
    // This history endpoint uses the NSE symbol. Its prices cannot stand in for a BSE listing.
    if (symbol && exchange === 'NSE') {
      try { trading = priceEvidence(await get('/historical_data', { stock_name: symbol, period: '1m', filter: 'price' }), now); }
      catch (error) {
        if (['STATE_UNAVAILABLE', 'REQUEST_DEFERRED'].includes(error.code)) throw error;
        priceWarning = 'IndianAPI historical prices unavailable';
      }
    }
    if (symbol && !etf) {
      try {
        ratios = await get('/historical_stats', { stock_name: symbol, stats: 'ratios' });
        if (ratios?.error) { ratios = {}; ratioWarning = 'IndianAPI historical ratios unavailable'; }
      } catch (error) {
        if (['STATE_UNAVAILABLE', 'REQUEST_DEFERRED'].includes(error.code)) throw error;
        ratioWarning = 'IndianAPI historical ratios unavailable';
      }
    }
    // ETFs without daily history and BSE listings can use verified exchange-specific quotes.
    // Do not use unlabelled percentChange or technical moving averages as session returns.
    if (!trading && (etf || exchange === 'BSE')) {
      const price = numeric(data.currentPrice?.[exchange]);
      if (price !== null && price > 0) trading = { source: `IndianAPI ${exchange} quote`,
        session: null, session_status: 'QUOTE_TIMESTAMP_UNVERIFIED', price,
        daily_change_pct: null, five_session_change_pct: null };
      const historyWarning = `${exchange === 'BSE' ? 'BSE' : 'ETF'} historical returns unavailable`;
      priceWarning = trading ? `${historyWarning}; snapshot quote has no verified session timestamp` : historyWarning;
    }
    const financials = etf ? { status: 'NOT_APPLICABLE', source: 'IndianAPI', facts: [], warnings: [],
      collected_at: new Date(now).toISOString() } : financialEvidence(data, config, ratios, now);
    if (ratioWarning) financials.warnings.push(ratioWarning);
    if (priceWarning) financials.warnings.push(priceWarning);
    const articles = select(newsCandidates(data), { ...config, aliases: [...(config.aliases || []), data.companyName] }, now);
    return { articles, events: upcomingEvents(data, config, now), diagnostic: null, diagnostic_code: null,
      instrument_type: etf ? 'ETF' : 'EQUITY', financials, trading };
  } catch (error) {
    // Never expose Axios errors: they contain authenticated request headers.
    if (['STATE_UNAVAILABLE', 'REQUEST_DEFERRED'].includes(error.code)) throw error;
    if (error.code === 'PROVIDER_COOLDOWN') return unavailable('IndianAPI cooldown is active; no new request was made', 'PROVIDER_COOLDOWN');
    const status = Number(error.response?.status || error.status);
    return unavailable(`IndianAPI request failed${status ? ` (HTTP ${status})` : ''}`,
      ['PROVIDER_AUTH_ERROR', 'PROVIDER_RATE_LIMIT', 'REQUEST_BUDGET_EXHAUSTED'].includes(error.code) ? error.code : 'PROVIDER_ERROR');
  }
}
module.exports = { fetchIndianCompany, priceEvidence, indianApiBaseUrl, verifyIndianTicker, createIndianBudget };
