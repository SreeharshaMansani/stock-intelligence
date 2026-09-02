'use strict';
// 4-Stage Per-Stock Processing: Collect -> Normalize -> Metrics -> Quality Assessment

const axios = require('axios');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const POS_WORDS = ['rise', 'gain', 'surge', 'profit', 'beat', 'rally', 'jump', 'climb', 'boost', 'strong', 'growth', 'upgrade', 'positive', 'record', 'soar', 'expand', 'outperform', 'bullish', 'momentum', 'win', 'wins', 'tops', 'approves', 'acquires', 'launches'];
const NEG_WORDS = ['fall', 'loss', 'miss', 'decline', 'drop', 'weakness', 'plunge', 'tumble', 'crash', 'weak', 'downgrade', 'negative', 'concern', 'risk', 'cut', 'slump', 'underperform', 'bearish', 'probe', 'fraud', 'penalty', 'fine', 'lawsuit', 'default', 'delay'];

let _yahooSession = null;
let _yahooSessionExpiry = 0;

async function getYahooSession() {
  const now = Date.now();
  if (_yahooSession && now < _yahooSessionExpiry) return _yahooSession;
  try {
    const res = await axios.get('https://fc.yahoo.com', {
      headers: { 'User-Agent': UA },
      maxRedirects: 5,
      validateStatus: () => true,
      timeout: 10000,
    });
    const setCookie = res.headers['set-cookie'];
    let cookie = setCookie ? setCookie.map(c => c.split(';')[0]).join('; ') : '';
    const crumbRes = await axios.get('https://query2.finance.yahoo.com/v1/test/getcrumb', {
      headers: { 'User-Agent': UA, Cookie: cookie },
      timeout: 10000,
    });
    const crumb = crumbRes.data;
    if (crumb && typeof crumb === 'string' && !crumb.includes('html')) {
      _yahooSession = { cookie, crumb };
      _yahooSessionExpiry = now + 30 * 60 * 1000;
      return _yahooSession;
    }
  } catch (err) {
    // Crumb fetch fallback handled gracefully
  }
  return null;
}

// ──────────────────────────────────────────────
// STAGE 1: RAW COLLECTION
// ──────────────────────────────────────────────

async function fetchRawGoogleNews(stockConfig) {
  const query = encodeURIComponent(stockConfig.query || stockConfig.stock);
  const url = `https://news.google.com/rss/search?q=${query}+when:2d&hl=en-IN&gl=IN&ceid=IN:en`;
  try {
    const res = await axios.get(url, {
      headers: { 'User-Agent': UA, Accept: 'application/rss+xml, application/xml, text/xml, */*' },
      responseType: 'text',
      timeout: 25000,
    });
    return res.data || '';
  } catch (err) {
    return '';
  }
}

async function fetchRawYahooData(ticker) {
  const cleanTicker = ticker.trim();
  const session = await getYahooSession();
  const headers = { 'User-Agent': UA };
  if (session?.cookie) headers.Cookie = session.cookie;
  const crumbParam = session?.crumb ? `crumb=${encodeURIComponent(session.crumb)}&` : '';

  const chartUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(cleanTicker)}?interval=1d&range=10d`;
  const modules = ['financialData', 'defaultKeyStatistics', 'summaryDetail', 'calendarEvents', 'majorHoldersBreakdown'].join(',');
  const quoteSummaryUrl = `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(cleanTicker)}?${crumbParam}modules=${modules}`;

  const [chartRes, summaryRes] = await Promise.allSettled([
    axios.get(chartUrl, { headers: { 'User-Agent': UA }, timeout: 25000, validateStatus: () => true }),
    axios.get(quoteSummaryUrl, { headers, timeout: 25000, validateStatus: () => true })
  ]);

  const rawChart = chartRes.status === 'fulfilled' ? chartRes.value.data?.chart?.result?.[0] : null;
  const rawSummary = summaryRes.status === 'fulfilled' ? summaryRes.value.data?.quoteSummary?.result?.[0] : null;

  return { rawChart, rawSummary };
}

async function fetchRawPromoterData(ticker) {
  const symbol = ticker.replace(/\.NS$/i, '').replace(/\.BO$/i, '');
  const url = `https://www.screener.in/company/${symbol}/consolidated/`;
  try {
    const res = await axios.get(url, {
      headers: {
        'User-Agent': UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      timeout: 12000,
      validateStatus: s => s < 500,
    });
    return res.data || '';
  } catch (err) {
    return '';
  }
}

async function collectRawStockData(stockConfig) {
  const { stock } = stockConfig;
  const [newsXml, yahooData, screenerHtml] = await Promise.allSettled([
    fetchRawGoogleNews(stockConfig),
    fetchRawYahooData(stock),
    fetchRawPromoterData(stock)
  ]);

  return {
    stockConfig,
    newsXml: newsXml.status === 'fulfilled' ? newsXml.value : '',
    yahooData: yahooData.status === 'fulfilled' ? yahooData.value : { rawChart: null, rawSummary: null },
    screenerHtml: screenerHtml.status === 'fulfilled' ? screenerHtml.value : '',
  };
}

// ──────────────────────────────────────────────
// STAGE 2: NORMALIZATION (0 vs null)
// ──────────────────────────────────────────────

function cleanHeadline(rawTitle) {
  if (!rawTitle) return { title: null, source: null, isValid: false };
  const lastDash = rawTitle.lastIndexOf(' - ');
  let title = lastDash > 0 ? rawTitle.substring(0, lastDash).trim() : rawTitle;
  let source = lastDash > 0 ? rawTitle.substring(lastDash + 3).trim() : 'Google News';

  const blockedSources = ['mshale', 'youtube', 'video'];
  if (blockedSources.some(b => source.toLowerCase().includes(b))) return { title: null, source: null, isValid: false };
  if (/\([a-zA-Z0-9_-]{7,15}\)/.test(title) || /SHARE NEWS TODAY/i.test(title) || /[\u0900-\u097F]/.test(title)) return { title: null, source: null, isValid: false };

  title = title
    .replace(/[\u{1F300}-\u{1FAFF}\u{1F600}-\u{1F64F}\u{2600}-\u{27BF}\u{1F900}-\u{1F9FF}\u{1F1E0}-\u{1F1FF}]/gu, '')
    .replace(/[🔴😍⚡💥🔥🚨📢👉₹]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (title.length < 15) return { title: null, source: null, isValid: false };
  return { title, source, isValid: true };
}

function normalizeNews(xmlText, stockConfig, globalSeenArticles = new Set()) {
  if (!xmlText) return [];
  const items = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/g;
  let m;
  const aliases = stockConfig.aliases || [];
  const now = Date.now();
  const isMonday = new Date().getDay() === 1;
  const cutoffMs = now - (isMonday ? 84 : 36) * 60 * 60 * 1000;

  while ((m = itemRegex.exec(xmlText)) !== null) {
    const block = m[1];
    const titleM = block.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/);
    const linkM = block.match(/<link>([\s\S]*?)<\/link>/);
    const descM = block.match(/<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/);
    const pubM = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/);

    const rawTitle = (titleM ? titleM[1] : '').trim();
    const { title, source, isValid } = cleanHeadline(rawTitle);
    if (!isValid || !title) continue;

    const rawDesc = (descM ? descM[1] : '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    const pubDate = (pubM ? pubM[1] : '').trim();
    const pubTimestamp = pubDate ? (new Date(pubDate).getTime() || 0) : 0;

    const textToMatch = (title + ' ' + rawDesc).toLowerCase();
    const hasAlias = aliases.length === 0 || aliases.some(alias => textToMatch.includes(alias.toLowerCase()));
    const isRecent = pubTimestamp >= cutoffMs;
    if (!hasAlias || !isRecent) continue;

    const articleHash = title.toLowerCase().replace(/\s+/g, '').slice(0, 100);
    if (globalSeenArticles.has(articleHash)) continue;
    globalSeenArticles.add(articleHash);

    // Compute basic sentiment per article
    const p = POS_WORDS.filter(w => textToMatch.includes(w)).length;
    const n = NEG_WORDS.filter(w => textToMatch.includes(w)).length;
    const sentiment = (p + n) === 0 ? 0 : parseFloat(((p - n) / (p + n)).toFixed(2));

    items.push({
      title,
      snippet: rawDesc.slice(0, 350) || null,
      link: (linkM ? linkM[1] : '').trim() || null,
      source: source || 'News',
      pubDate: pubDate || null,
      sentiment,
    });
    if (items.length >= 8) break;
  }
  return items;
}

function numOrNull(val) {
  if (val == null) return null;
  const n = typeof val === 'number' ? val : parseFloat(val);
  return Number.isFinite(n) ? n : null;
}

function normalizeStockData(raw, globalSeenArticles) {
  const { stockConfig, newsXml, yahooData, screenerHtml } = raw;
  const { rawChart, rawSummary } = yahooData;
  const meta = rawChart?.meta || {};
  const closes = (rawChart?.indicators?.quote?.[0]?.close || []).filter(x => x != null);

  const regularPrice = numOrNull(meta.regularMarketPrice) ?? numOrNull(closes[closes.length - 1]);
  const prevClose = numOrNull(meta.previousClose) ?? numOrNull(closes[closes.length - 2]);
  const high52 = numOrNull(meta.fiftyTwoWeekHigh);
  const low52 = numOrNull(meta.fiftyTwoWeekLow);

  const priceObj = regularPrice !== null ? {
    current_price: regularPrice,
    prev_close: prevClose,
    high_52w: high52,
    low_52w: low52,
    closes,
    currency: meta.currency || 'INR',
    status: 'ok',
  } : {
    current_price: null,
    prev_close: null,
    high_52w: null,
    low_52w: null,
    closes: [],
    currency: 'INR',
    status: 'unavailable',
  };

  const fd = rawSummary?.financialData || {};
  const ks = rawSummary?.defaultKeyStatistics || {};
  const sd = rawSummary?.summaryDetail || {};
  const ce = rawSummary?.calendarEvents || {};
  const mh = rawSummary?.majorHoldersBreakdown || {};

  const deRaw = numOrNull(fd.debtToEquity?.raw);
  const roeRaw = numOrNull(fd.returnOnEquity?.raw);
  const revGrowthRaw = numOrNull(fd.revenueGrowth?.raw);
  const epsGrowthRaw = numOrNull(fd.earningsGrowth?.raw);
  const marginRaw = numOrNull(fd.profitMargins?.raw);
  const peRaw = numOrNull(sd.trailingPE?.raw) ?? numOrNull(ks.trailingPE?.raw);
  const fwdPeRaw = numOrNull(sd.forwardPE?.raw) ?? numOrNull(ks.forwardPE?.raw);
  const ocfRaw = numOrNull(fd.operatingCashflow?.raw);
  const netIncomeRaw = numOrNull(fd.netIncomeToCommon?.raw);
  const fcfRaw = numOrNull(fd.freeCashflow?.raw);
  const totalDebtRaw = numOrNull(fd.totalDebt?.raw);
  const instRaw = numOrNull(mh.institutionsPercentHeld?.raw);

  let nextEarningsDate = null;
  const earnDates = ce.earnings?.earningsDate;
  if (Array.isArray(earnDates) && earnDates[0]?.raw) {
    nextEarningsDate = new Date(earnDates[0].raw * 1000).toISOString().split('T')[0];
  }

  // Screener.in promoter & pledge extraction
  let promoterHolding = null;
  let promoterPledge = null;
  if (screenerHtml) {
    const pMatch = screenerHtml.match(/Promoters[\s\S]{0,300}?(\d{1,3}\.\d{1,2})\s*%/i);
    const plMatch = screenerHtml.match(/Pledged[\s\S]{0,200}?(\d{1,3}\.\d{1,2})\s*%/i);
    if (pMatch) promoterHolding = parseFloat(pMatch[1]);
    if (plMatch) promoterPledge = parseFloat(plMatch[1]);
  }

  const fundamentalsObj = {
    roe_pct: roeRaw !== null ? parseFloat((roeRaw * 100).toFixed(2)) : null,
    debt_to_equity: deRaw !== null ? parseFloat((deRaw / 100).toFixed(2)) : null,
    revenue_growth_pct: revGrowthRaw !== null ? parseFloat((revGrowthRaw * 100).toFixed(2)) : null,
    eps_growth_pct: epsGrowthRaw !== null ? parseFloat((epsGrowthRaw * 100).toFixed(2)) : null,
    profit_margin_pct: marginRaw !== null ? parseFloat((marginRaw * 100).toFixed(2)) : null,
    pe_ratio: peRaw !== null ? parseFloat(peRaw.toFixed(1)) : null,
    forward_pe: fwdPeRaw !== null ? parseFloat(fwdPeRaw.toFixed(1)) : null,
    operating_cashflow: ocfRaw,
    net_income: netIncomeRaw,
    free_cashflow: fcfRaw,
    total_debt: totalDebtRaw,
    institutions_pct: instRaw !== null ? parseFloat((instRaw * 100).toFixed(1)) : null,
    promoter_holding_pct: promoterHolding,
    promoter_pledge_pct: promoterPledge,
    next_earnings_date: nextEarningsDate,
  };

  const newsList = normalizeNews(newsXml, stockConfig, globalSeenArticles);

  return {
    stock: stockConfig.stock,
    ticker: stockConfig.stock,
    sector: stockConfig.sector_summary || null,
    exposures: stockConfig.exposures || [],
    price: priceObj,
    fundamentals: fundamentalsObj,
    news: newsList,
    timestamps: { collected_at: new Date().toISOString() },
  };
}

// ──────────────────────────────────────────────
// STAGE 3: DETERMINISTIC METRICS
// ──────────────────────────────────────────────

function calculateStockMetrics(normalized) {
  const { price, fundamentals, news } = normalized;

  // Price calculations
  let pct_change_1d = null;
  let pct_change_5d = null;
  let distance_52w_high_pct = null;

  if (price.current_price !== null) {
    if (price.prev_close && price.prev_close > 0) {
      pct_change_1d = parseFloat(((price.current_price / price.prev_close - 1) * 100).toFixed(2));
    }
    const closes = price.closes || [];
    if (closes.length >= 6) {
      const close5dAgo = closes[closes.length - 6];
      if (close5dAgo > 0) {
        pct_change_5d = parseFloat(((price.current_price / close5dAgo - 1) * 100).toFixed(2));
      }
    }
    if (price.high_52w && price.high_52w > 0) {
      distance_52w_high_pct = parseFloat(((price.current_price / price.high_52w - 1) * 100).toFixed(2));
    }
  }

  // Sentiment calculation
  const sentiments = news.map(n => n.sentiment).filter(s => s !== null);
  const avg_sentiment = sentiments.length > 0
    ? parseFloat((sentiments.reduce((a, b) => a + b, 0) / sentiments.length).toFixed(2))
    : 0;

  // Valuation & Cash flow ratios
  let ocf_vs_net_income = null;
  if (fundamentals.operating_cashflow !== null && fundamentals.net_income !== null && fundamentals.net_income !== 0) {
    ocf_vs_net_income = parseFloat((fundamentals.operating_cashflow / fundamentals.net_income).toFixed(2));
  }

  return {
    ...normalized,
    metrics: {
      pct_change_1d,
      pct_change_5d,
      distance_52w_high_pct,
      avg_sentiment,
      ocf_vs_net_income,
    }
  };
}

// ──────────────────────────────────────────────
// STAGE 4: DATA QUALITY GATE
// ──────────────────────────────────────────────

function assessDataQuality(stockWithMetrics) {
  const { price, fundamentals, news } = stockWithMetrics;

  const hasPrice = price.current_price !== null;
  const fundamentalValues = Object.values(fundamentals).filter(v => v !== null);
  const hasFundamentals = fundamentalValues.length >= 3;
  const hasNews = news.length > 0;

  let qualityGate = 'PASS';
  const warnings = [];

  if (!hasPrice) {
    qualityGate = 'PARTIAL';
    warnings.push('Price data missing');
  }
  if (!hasFundamentals) {
    if (qualityGate === 'PASS') qualityGate = 'PARTIAL';
    warnings.push('Key fundamentals unavailable');
  }
  if (!hasNews) {
    warnings.push('No recent company-specific news');
  }

  return {
    ...stockWithMetrics,
    quality_gate: {
      status: qualityGate,
      has_price: hasPrice,
      has_fundamentals: hasFundamentals,
      has_news: hasNews,
      warnings,
    }
  };
}

// ──────────────────────────────────────────────
// PIPELINE WRAPPER (Per Stock Fault Tolerance)
// ──────────────────────────────────────────────

async function processStock(stockConfig, globalSeenArticles = new Set()) {
  try {
    const raw = await collectRawStockData(stockConfig);
    const normalized = normalizeStockData(raw, globalSeenArticles);
    const withMetrics = calculateStockMetrics(normalized);
    const finalStock = assessDataQuality(withMetrics);

    console.log(`  ✓ ${finalStock.stock}: Price ₹${finalStock.price.current_price ?? 'N/A'} | Quality: ${finalStock.quality_gate.status} | News: ${finalStock.news.length}`);
    return finalStock;
  } catch (err) {
    console.error(`  ✗ Error processing ${stockConfig.stock}:`, err.message);
    return {
      stock: stockConfig.stock,
      ticker: stockConfig.stock,
      sector: stockConfig.sector_summary || null,
      exposures: stockConfig.exposures || [],
      price: { current_price: null, prev_close: null, status: 'failed' },
      fundamentals: {},
      news: [],
      metrics: { pct_change_1d: null, pct_change_5d: null, avg_sentiment: 0 },
      quality_gate: { status: 'DEGRADED', warnings: [`Fatal collection failure: ${err.message}`] }
    };
  }
}

module.exports = {
  collectRawStockData,
  normalizeStockData,
  calculateStockMetrics,
  assessDataQuality,
  processStock,
};
