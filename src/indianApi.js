'use strict';
const axios = require('axios');
const { selectCompanyNews, safeUrl, plainText } = require('./newsEvidence');
const { stableHash } = require('./runtimeState');
const { positiveInteger } = require('./requestBudget');
const HOSTS = new Set(['https://stock.indianapi.in', 'https://dev.indianapi.in', 'https://analyst.indianapi.in', 'https://pro.indianapi.in']);
const nameKey = s => String(s || '').toLowerCase().replace(/\betf\b/g, 'exchange traded fund').replace(/\b(limited|ltd)\b/g, '').replace(/[^a-z0-9]/g, '');
const isEtf = data => /\betf\b|\bexchange traded fund\b/i.test(data.companyName || '');
const numeric = v => (typeof v === 'number' || (typeof v === 'string' && /^-?\d+(?:\.\d+)?$/.test(v.trim()))) && Number.isFinite(Number(v)) ? Number(v) : null;
const METRICS = { INC: ['TotalRevenue', 'NetIncome', 'OperatingIncome'], BAL: ['TotalDebt', 'TotalEquity', 'TotalAssets'], CAS: ['CashfromOperatingActivities', 'CapitalExpenditures'] };
function identityMatches(data, config) {
  const symbol = config.stock.replace(/\.(NS|BO)$/i, '').toUpperCase();
  const profile = data.companyProfile || {};
  const code = /\.BO$/i.test(config.stock) ? profile.exchangeCodeBse : profile.exchangeCodeNse;
  if (code && String(code).toUpperCase() === symbol) return true;
  if (code) return false;
  return [config.simple, ...(config.aliases || [])].filter(Boolean).some(n => nameKey(n) === nameKey(data.companyName));
}
function financialEvidence(data, config, ratios = {}, now = Date.now()) {
  const facts = [], warnings = [];
  const link = 'https://indianapi.in/documentation/indian-stock-market';
  const add = (text, unit, period, metric, value) => facts.push({ evidence_id: `${config.stock}:F${facts.length + 1}`,
    company_id: config.stock, source: 'IndianAPI', link, text, unit, period, metric, value });
  const periods = (Array.isArray(data.financials) ? data.financials : [])
    .filter(p => p.Type === 'Annual' && /^\d{4}-\d{2}-\d{2}$/.test(p.EndDate || '') && Number.isFinite(Date.parse(p.EndDate)) && Date.parse(p.EndDate) <= now)
    .sort((a,b) => b.EndDate.localeCompare(a.EndDate)).slice(0, 2);
  for (const p of periods) {
    if (p.StatementDate && p.StatementDate !== p.EndDate) warnings.push(`Provider StatementDate differs from EndDate for ${p.EndDate}; use EndDate as the reported period, not a filing date.`);
    if (now - Date.parse(p.EndDate) > 550 * 86400000) { warnings.push(`Stale annual period ${p.EndDate} excluded.`); continue; }
    for (const [section, keys] of Object.entries(METRICS)) {
      for (const key of keys) {
        const entries = (p.stockFinancialMap?.[section] || []).filter(v => v.key === key);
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
    const raw = item.url;
    // This verified response uses Livemint-relative article paths.
    const link = typeof raw === 'string' && raw.startsWith('/') && !raw.startsWith('//') ? new URL(raw, 'https://www.livemint.com').href : raw;
    if (!safeUrl(link) || typeof item.headline !== 'string') return [];
    return [{ title: plainText(item.headline), summary: typeof item.summary === 'string' ? plainText(item.summary).slice(0, 1000) : '',
      source: new URL(link).hostname.replace(/^www\./, ''),
      published_at: item.lastPublishedDate || item.date || null, link, discovery_source: 'IndianAPI' }];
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
      if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        !Number.isFinite(Date.parse(date)) || date < today || date > latest ||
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
  const dataset = data?.datasets?.find(item => item.metric === 'Price');
  if (!dataset || dataset.meta?.is_weekly !== false || !Array.isArray(dataset.values)) return null;
  const byDate = new Map();
  for (const point of dataset.values) {
    if (!Array.isArray(point) || !/^\d{4}-\d{2}-\d{2}$/.test(point[0] || '')) continue;
    const close = numeric(point[1]);
    if (close !== null && close > 0 && Date.parse(point[0]) <= now) byDate.set(point[0], close);
  }
  const bars = [...byDate].sort((a, b) => a[0].localeCompare(b[0])).slice(-6);
  if (!bars.length) return null;
  const price = bars.at(-1)[1];
  const change = prior => prior > 0 ? Number(((price / prior - 1) * 100).toFixed(2)) : null;
  return { source: 'IndianAPI historical daily price', session: bars.at(-1)[0],
    session_status: 'LATEST_AVAILABLE', price,
    daily_change_pct: bars.length >= 2 ? change(bars.at(-2)[1]) : null,
    five_session_change_pct: bars.length === 6 ? change(bars[0][1]) : null,
    bars: bars.map(([date, close]) => ({ date, close })) };
}
async function fetchIndianCompany(config, { http = axios, env = process.env, select = selectCompanyNews,
  now = Date.now(), cache, budget } = {}) {
  const unavailable = (diagnostic, diagnostic_code = 'PROVIDER_ERROR') => ({ articles: [], events: [], diagnostic, diagnostic_code, trading: null,
    financials: { status: 'UNAVAILABLE', source: 'IndianAPI', facts: [], warnings: [diagnostic] } });
  if (!env.INDIAN_API_KEY) return unavailable('IndianAPI key not configured');
  const base = (env.INDIAN_API_BASE_URL || 'https://stock.indianapi.in').replace(/\/+$/, '');
  if (!HOSTS.has(base)) return unavailable('IndianAPI host is not an approved provider host');
  const snapshotTtl = positiveInteger(env.DATA_CACHE_MINUTES, 60, 1440) * 60000;
  const ratioTtl = positiveInteger(env.RATIO_CACHE_DAYS, 7, 30) * 86400000;
  const cacheInfo = [];
  const get = async (route, params, { ttl = snapshotTtl, variant = null, valid = value => value && !value.error } = {}) => {
    const key = `indian:v1:${stableHash({ base, company: config.stock, route, params, variant })}`;
    const readCache = async () => {
      try { return cache ? await cache.get(key) : null; }
      catch { throw Object.assign(new Error('Pipeline cache is unavailable'), { code: 'STATE_UNAVAILABLE' }); }
    };
    const cached = await readCache();
    if (cached && valid(cached.data)) {
      cacheInfo.push({ endpoint: route, status: 'CACHED', fetched_at: cached.fetched_at });
      return cached.data;
    }
    const request = async () => (await http.get(base + route, { params,
      headers: { 'X-Api-Key': env.INDIAN_API_KEY }, maxRedirects: 0, timeout: 20000, maxContentLength: 3000000 })).data;
    const data = budget ? await budget.run(request) : await request();
    if (valid(data)) {
      const fetched_at = new Date(now).toISOString();
      if (cache) {
        try { await cache.set(key, { data, fetched_at }, ttl); }
        catch { throw Object.assign(new Error('Pipeline cache write failed'), { code: 'STATE_UNAVAILABLE' }); }
      }
      cacheInfo.push({ endpoint: route, status: 'FETCHED', fetched_at });
    }
    return data;
  };
  try {
    const ticker = config.stock.replace(/\.(NS|BO)$/i, '');
    const stockOptions = { valid: value => value?.error === 'Stock not found' ||
      (value && !value.error && identityMatches(value, config)) };
    let data = await get('/stock', { name: ticker }, stockOptions);
    // Retry a name only on an explicit lookup miss, never on auth errors or a mismatched company.
    if (data?.error === 'Stock not found' && config.simple && config.simple !== ticker) {
      data = await get('/stock', { name: config.simple }, stockOptions);
    }
    if (data?.error) return unavailable('IndianAPI stock lookup failed', 'LOOKUP_FAILED');
    if (!data || !identityMatches(data, config)) return unavailable('IndianAPI company identity mismatch; data excluded', 'IDENTITY_MISMATCH');
    const etf = isEtf(data);
    let ratios = {}, ratioWarning = null;
    // Confirmed company symbol from this response, not a second fuzzy name lookup.
    const symbol = data.companyProfile?.exchangeCodeNse;
    let trading = null, priceWarning = null;
    if (symbol) {
      try { trading = priceEvidence(await get('/historical_data', { stock_name: symbol, period: '1m', filter: 'price' },
        { valid: value => priceEvidence(value, now) !== null }), now); }
      catch (error) {
        if (error.code === 'STATE_UNAVAILABLE') throw error;
        priceWarning = 'IndianAPI historical prices unavailable';
      }
    }
    if (symbol && !etf) {
      try {
        ratios = await get('/historical_stats', { stock_name: symbol, stats: 'ratios' }, {
          ttl: ratioTtl,
          // New/changed reported financials invalidate the weekly ratio cache early.
          variant: stableHash(data.financials || []),
          valid: value => value && typeof value === 'object' && !Array.isArray(value) && !value.error,
        });
        if (ratios?.error) { ratios = {}; ratioWarning = 'IndianAPI historical ratios unavailable'; }
      } catch (error) {
        if (error.code === 'STATE_UNAVAILABLE') throw error;
        ratioWarning = 'IndianAPI historical ratios unavailable';
      }
    }
    // ETFs without exchange identifiers still have an identity-checked exchange-specific quote.
    // Do not use unlabelled percentChange or technical moving averages as session returns.
    if (!trading && etf) {
      const exchange = /\.BO$/i.test(config.stock) ? 'BSE' : 'NSE';
      const price = numeric(data.currentPrice?.[exchange]);
      if (price !== null && price > 0) trading = { source: `IndianAPI ${exchange} quote`,
        session: null, session_status: 'QUOTE_TIMESTAMP_UNVERIFIED', price,
        daily_change_pct: null, five_session_change_pct: null, bars: [] };
      priceWarning = priceWarning || 'ETF historical returns unavailable; snapshot quote has no verified session timestamp';
    }
    const financials = etf ? { status: 'NOT_APPLICABLE', source: 'IndianAPI', facts: [], warnings: [],
      collected_at: new Date(now).toISOString() } : financialEvidence(data, config, ratios, now);
    if (ratioWarning) financials.warnings.push(ratioWarning);
    if (priceWarning) financials.warnings.push(priceWarning);
    const articles = select(newsCandidates(data), { ...config, aliases: [...(config.aliases || []), data.companyName] }, now);
    return { articles, events: upcomingEvents(data, config, now), diagnostic: null, diagnostic_code: null,
      instrument_type: etf ? 'ETF' : 'EQUITY', financials, trading, cache_info: cacheInfo };
  } catch (error) {
    // Never expose Axios errors: they contain authenticated request headers.
    if (error.code === 'STATE_UNAVAILABLE') throw error;
    if (error.code === 'PROVIDER_COOLDOWN') return unavailable('IndianAPI cooldown is active; no new request was made', 'PROVIDER_COOLDOWN');
    const status = Number(error.response?.status || error.status);
    return unavailable(`IndianAPI request failed${status ? ` (HTTP ${status})` : ''}`,
      ['PROVIDER_AUTH_ERROR', 'PROVIDER_RATE_LIMIT', 'REQUEST_BUDGET_EXHAUSTED'].includes(error.code) ? error.code : 'PROVIDER_ERROR');
  }
}
module.exports = { fetchIndianCompany, financialEvidence, identityMatches, newsCandidates, priceEvidence, upcomingEvents };
