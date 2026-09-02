'use strict';
/**
 * stock.js
 * Per-stock data pipeline:
 *   - Google News fetch + parse + filter + sentiment
 *   - Yahoo Finance: price (v8 chart + v7 quote fallback + DB cache)
 *   - Yahoo Finance: fundamentals (15-point expanded quoteSummary)
 *   - Screener.in: promoter holding + pledge % (graceful fallback)
 */

const axios = require('axios');
const { filterSeenHeadlines, getLatestStockRow } = require('./db');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const POS_WORDS = ['rise','gain','surge','profit','beat','rally','jump','climb','boost','strong','growth','upgrade','positive','record','soar','expand','outperform','bullish','momentum','win','wins','tops','approves','acquires','launches'];
const NEG_WORDS = ['fall','loss','miss','decline','drop','weakness','plunge','tumble','crash','weak','downgrade','negative','concern','risk','cut','slump','underperform','bearish','probe','fraud','penalty','fine','lawsuit','default','delay'];

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function str(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'object') return v._ || v['#'] || JSON.stringify(v);
  return String(v);
}

// ──────────────────────────────────────────────
// Google News RSS — Per Stock
// ──────────────────────────────────────────────
async function fetchStockNews(stockConfig) {
  const query = encodeURIComponent(stockConfig.query);
  const url = `https://news.google.com/rss/search?q=${query}+when:2d&hl=en-IN&gl=IN&ceid=IN:en`;
  try {
    const res = await axios.get(url, {
      headers: { 'User-Agent': UA, Accept: 'application/rss+xml, application/xml, text/xml, */*' },
      responseType: 'text',
      timeout: 40000,
    });
    return res.data;
  } catch (err) {
    console.warn(`[Stock News] Failed for ${stockConfig.stock}:`, err.message);
    return '';
  }
}

/** Clean and validate news headline */
function cleanNewsHeadline(rawTitle) {
  if (!rawTitle) return { title: '', source: 'Google News', isValid: false };

  const lastDash = rawTitle.lastIndexOf(' - ');
  let title  = lastDash > 0 ? rawTitle.substring(0, lastDash).trim() : rawTitle;
  let source = lastDash > 0 ? rawTitle.substring(lastDash + 3).trim() : 'Google News';

  // 1. Filter out spammy/junk sources and video scrapers
  const blockedSources = ['mshale', 'youtube', 'video'];
  if (blockedSources.some(b => source.toLowerCase().includes(b))) {
    return { title: '', source: '', isValid: false };
  }

  // 2. Reject video hash IDs e.g. (fF5vwYosiY) or repetitive clickbait phrases
  if (/\([a-zA-Z0-9_-]{7,15}\)/.test(title) || /SHARE NEWS TODAY/i.test(title)) {
    return { title: '', source: '', isValid: false };
  }

  // 3. Reject non-Latin/Hindi video title clickbait (Devanagari script)
  if (/[\u0900-\u097F]/.test(title)) {
    return { title: '', source: '', isValid: false };
  }

  // 4. Strip emojis and special spam symbols
  title = title
    .replace(/[\u{1F300}-\u{1FAFF}\u{1F600}-\u{1F64F}\u{2600}-\u{27BF}\u{1F900}-\u{1F9FF}\u{1F1E0}-\u{1F1FF}]/gu, '')
    .replace(/[🔴😍⚡💥🔥🚨📢👉₹]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();

  // If title is too short or empty after stripping
  if (title.length < 15) {
    return { title: '', source: '', isValid: false };
  }

  return { title, source, isValid: true };
}

/** Parse RSS XML and return normalized article objects */
function parseStockNews(xmlText, stockConfig) {
  if (!xmlText) return [];
  const items = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = itemRegex.exec(xmlText)) !== null) {
    const block = m[1];
    const titleM   = block.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/);
    const linkM    = block.match(/<link>([\s\S]*?)<\/link>/);
    const descM    = block.match(/<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/);
    const pubM     = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/);

    const rawTitle = str(titleM ? titleM[1] : '').trim();
    if (!rawTitle) continue;

    const { title, source, isValid } = cleanNewsHeadline(rawTitle);
    if (!isValid) continue;

    const rawDesc  = str(descM ? descM[1] : '')
      .replace(/<[^>]+>/g, '')
      .replace(/[\u{1F300}-\u{1FAFF}\u{1F600}-\u{1F64F}\u{2600}-\u{27BF}]/gu, '')
      .replace(/\s+/g, ' ')
      .trim();
    const pubDate  = str(pubM ? pubM[1] : '').trim();
    const pubTimestamp = pubDate ? (new Date(pubDate).getTime() || 0) : 0;

    items.push({
      stock: stockConfig.stock,
      title,
      snippet: rawDesc.slice(0, 400),
      link:    str(linkM ? linkM[1] : '').trim(),
      pubDate,
      pubTimestamp,
      source,
    });
  }
  return items;
}

/** Filter — Alias + Date */
function filterByAliasAndDate(articles, stockConfig) {
  const aliases = stockConfig.aliases || [];
  const now = Date.now();
  const isMonday = new Date().getDay() === 1;
  const cutoffMs = now - (isMonday ? 84 : 36) * 60 * 60 * 1000;

  return articles.filter(a => {
    const text = (a.title + ' ' + (a.snippet || '')).toLowerCase();
    const hasAlias = aliases.some(alias => text.includes(alias.toLowerCase()));
    const isRecent = a.pubTimestamp >= cutoffMs;
    return hasAlias && isRecent;
  });
}

/** Score sentiment */
function scoreSentiment(articles) {
  return articles.map(a => {
    const text = (a.title + ' ' + (a.snippet || '')).toLowerCase();
    const p = POS_WORDS.filter(w => text.includes(w)).length;
    const n = NEG_WORDS.filter(w => text.includes(w)).length;
    const score = (p + n) === 0 ? 0 : (p - n) / (p + n);
    return { ...a, sentiment: parseFloat(score.toFixed(2)) };
  });
}

/** Build News Bundle */
function buildNewsBundle(articles) {
  const titles    = articles.map(a => a.title);
  const snippets  = articles.map(a => a.snippet || '');
  const sources   = articles.map(a => a.source);
  const sentiments = articles.map(a => a.sentiment);
  const links     = articles.map(a => a.link);

  const article_count = titles.length;
  const top_headline  = titles[0] || '';
  const avg_sentiment = sentiments.length === 0 ? 0 :
    parseFloat((sentiments.reduce((a, b) => a + b, 0) / sentiments.length).toFixed(2));
  const sources_csv   = [...new Set(sources)].slice(0, 5).join(', ') || '';
  const news_text   = article_count === 0
    ? 'No company-specific news available in last 36 hours'
    : titles.map((t, i) => `Title: ${t}\nSummary: ${snippets[i] || ''}`).join('\n\n').slice(0, 4000);

  return { article_count, top_headline, avg_sentiment, sources_csv, news_text, titles, snippets, sources: sources_csv, links };
}


// ──────────────────────────────────────────────
// Yahoo Finance Price Data
// ──────────────────────────────────────────────
async function fetchPriceData(ticker) {
  const FAILED = {
    current_price: 0, prev_close: 0,
    pct_change_1d: 0, pct_change_5d: 0,
    fifty_two_week_high: 0, fifty_two_week_low: 0,
    distance_52w_high_pct: 0, currency: 'INR', price_status: 'unavailable',
  };

  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker.trim())}?interval=1d&range=10d`;
    const res = await axios.get(url, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      timeout: 30000,
      validateStatus: () => true,
    });

    const src = res.data;
    const result = src?.chart?.result?.[0];
    const err    = src?.chart?.error;
    if (err || !result) return FAILED;

    const meta   = result.meta || {};
    const closes = (result.indicators?.quote?.[0]?.close || []).filter(x => x != null);
    const price  = meta.regularMarketPrice || closes[closes.length - 1] || 0;
    const prev   = meta.previousClose      || closes[closes.length - 2] || 0;
    const high52 = meta.fiftyTwoWeekHigh   || 0;
    const low52  = meta.fiftyTwoWeekLow    || 0;

    if (!price || isNaN(price) || price === 0) return { ...FAILED, price_status: 'fetch_failed' };

    const pct1d = prev > 0 ? ((price / prev - 1) * 100) : 0;
    const close5dAgo = closes.length >= 6 ? closes[closes.length - 6] : closes[0];
    const pct5d = close5dAgo > 0 ? ((price / close5dAgo - 1) * 100) : 0;
    const distHigh = high52 > 0 ? ((price / high52 - 1) * 100) : 0;

    return {
      current_price:          parseFloat(price.toFixed(2)),
      prev_close:             parseFloat(prev.toFixed(2)),
      pct_change_1d:          parseFloat(pct1d.toFixed(2)),
      pct_change_5d:          parseFloat(pct5d.toFixed(2)),
      fifty_two_week_high:    parseFloat(high52.toFixed(2)),
      fifty_two_week_low:     parseFloat(low52.toFixed(2)),
      distance_52w_high_pct:  parseFloat(distHigh.toFixed(2)),
      currency:               meta.currency || 'INR',
      price_status:           'ok',
    };
  } catch (err) {
    console.warn(`[Price] Failed for ${ticker}:`, err.message);
    return FAILED;
  }
}

async function fetchPriceFromQuote(ticker) {
  const FAILED = null;
  try {
    const url = `https://query1.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(ticker.trim())}`;
    const res = await axios.get(url, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      timeout: 20000,
    });
    const result = res.data?.quoteResponse?.result?.[0];
    if (!result) return FAILED;

    const price = result.regularMarketPrice || 0;
    const prev = result.regularMarketPreviousClose || 0;
    const high52 = result.fiftyTwoWeekHigh || 0;
    const low52 = result.fiftyTwoWeekLow || 0;
    const pct1d = result.regularMarketChangePercent || 0;
    const computedPct1d = prev > 0 ? ((price / prev - 1) * 100) : pct1d;
    const distHigh = high52 > 0 ? ((price / high52 - 1) * 100) : 0;

    return {
      current_price:          parseFloat(price.toFixed(2)),
      prev_close:             parseFloat(prev.toFixed(2)),
      pct_change_1d:          parseFloat(computedPct1d.toFixed(2)),
      pct_change_5d:          0,
      fifty_two_week_high:    parseFloat(high52.toFixed(2)),
      fifty_two_week_low:     parseFloat(low52.toFixed(2)),
      distance_52w_high_pct:  parseFloat(distHigh.toFixed(2)),
      currency:               result.currency || 'INR',
      price_status:           'ok',
    };
  } catch (err) {
    console.warn(`[Price Quote Fallback] Failed for ${ticker}:`, err.message);
    return FAILED;
  }
}


// ──────────────────────────────────────────────
// Yahoo Finance Session (crumb + cookie)
// ──────────────────────────────────────────────
let _yahooSession = null;
let _yahooSessionExpiry = 0;

async function getYahooSession() {
  const now = Date.now();
  if (_yahooSession && now < _yahooSessionExpiry) {
    return _yahooSession;
  }
  try {
    const res = await axios.get('https://fc.yahoo.com', {
      headers: { 'User-Agent': UA },
      maxRedirects: 5,
      validateStatus: () => true,
      timeout: 10000,
    });
    const setCookie = res.headers['set-cookie'];
    let cookie = '';
    if (setCookie) {
      cookie = setCookie.map(c => c.split(';')[0]).join('; ');
    }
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
    console.warn(`[Yahoo Session] Failed to fetch crumb/cookie:`, err.message);
  }
  return null;
}


// ──────────────────────────────────────────────
// Yahoo Finance — 15-Point Fundamentals
// ──────────────────────────────────────────────
function fmt(raw, multiplier = 1, decimals = 2, suffix = '') {
  if (raw == null || isNaN(raw)) return 'N/A';
  return `${(raw * multiplier).toFixed(decimals)}${suffix}`;
}

function fmtCurrency(raw) {
  if (raw == null || isNaN(raw) || raw === 0) return 'N/A';
  const abs = Math.abs(raw);
  const sign = raw < 0 ? '-' : '';
  if (abs >= 1e12) return `${sign}₹${(abs / 1e12).toFixed(2)}T`;
  if (abs >= 1e9)  return `${sign}₹${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e7)  return `${sign}₹${(abs / 1e7).toFixed(2)}Cr`;
  return `${sign}₹${abs.toFixed(0)}`;
}

async function fetchFundamentals(ticker) {
  const NA = 'N/A';
  const FAILED = {
    roe: NA, debt_to_equity: NA, interest_coverage: NA,
    revenue_growth: NA, eps_growth: NA,
    operating_cashflow: NA, net_income: NA, free_cashflow: NA,
    pe_ratio: NA, forward_pe: NA,
    profit_margins: NA, earnings_growth: NA,
    institutions_pct: NA,
    next_earnings_date: NA,
    total_debt: NA,
    fundamentals_fetch_status: 'failed',
  };

  try {
    const session = await getYahooSession();
    const headers = { 'User-Agent': UA };
    if (session?.cookie) headers.Cookie = session.cookie;

    const crumbParam = session?.crumb ? `crumb=${encodeURIComponent(session.crumb)}&` : '';
    const modules = [
      'financialData',
      'defaultKeyStatistics',
      'summaryDetail',
      'calendarEvents',
      'majorHoldersBreakdown',
    ].join(',');
    const url = `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(ticker.trim())}?${crumbParam}modules=${modules}`;

    const res = await axios.get(url, {
      headers,
      timeout: 20000,
      validateStatus: () => true,
    });

    const result = res.data?.quoteSummary?.result?.[0];
    if (!result) return FAILED;

    const fd = result.financialData        || {};
    const ks = result.defaultKeyStatistics || {};
    const sd = result.summaryDetail        || {};
    const ce = result.calendarEvents       || {};
    const mh = result.majorHoldersBreakdown || {};

    // ── #1 ROE ──────────────────────────────────────────────
    const roeRaw = fd.returnOnEquity?.raw;
    const roe = roeRaw != null ? fmt(roeRaw, 100, 2, '%') : (fd.returnOnEquity?.fmt || NA);

    // ── #2 Debt/Equity ───────────────────────────────────────
    const deRaw = fd.debtToEquity?.raw;
    // Yahoo returns D/E as a percentage (e.g. 42 = 0.42x), normalize to ratio
    const debt_to_equity = deRaw != null ? `${(deRaw / 100).toFixed(2)}x` : (fd.debtToEquity?.fmt || NA);

    // ── #3 Interest Coverage (EBITDA / Interest Expense) ─────
    const ebitdaRaw = fd.ebitda?.raw;
    const interestExpRaw = fd.interestExpense?.raw ? Math.abs(fd.interestExpense.raw) : null;
    let interest_coverage = NA;
    if (ebitdaRaw && interestExpRaw && interestExpRaw > 0) {
      interest_coverage = `${(ebitdaRaw / interestExpRaw).toFixed(1)}x`;
    } else if (fd.ebitda?.fmt) {
      interest_coverage = 'N/A (interest expense unavailable)';
    }

    // ── #4 Revenue Growth (YoY) ──────────────────────────────
    const revGrowthRaw = fd.revenueGrowth?.raw;
    const revenue_growth = revGrowthRaw != null ? fmt(revGrowthRaw, 100, 2, '%') : (fd.revenueGrowth?.fmt || NA);

    // ── #5 EPS Growth ────────────────────────────────────────
    const epsGrowthRaw = fd.earningsGrowth?.raw;
    const eps_growth = epsGrowthRaw != null ? fmt(epsGrowthRaw, 100, 2, '%') : (fd.earningsGrowth?.fmt || NA);

    // ── #6 OCF vs Net Income (quality check) ─────────────────
    const ocfRaw = fd.operatingCashflow?.raw;
    const netIncomeRaw = fd.netIncomeToCommon?.raw;
    const operating_cashflow = ocfRaw != null ? fmtCurrency(ocfRaw) : (fd.operatingCashflow?.fmt || NA);
    const net_income = netIncomeRaw != null ? fmtCurrency(netIncomeRaw) : (fd.netIncomeToCommon?.fmt || NA);
    let ocf_vs_net_income = NA;
    if (ocfRaw != null && netIncomeRaw != null && netIncomeRaw !== 0) {
      const ratio = (ocfRaw / netIncomeRaw).toFixed(2);
      // OCF/NetIncome > 1 = healthy (real cash backing reported profit)
      ocf_vs_net_income = `${ratio}x ${parseFloat(ratio) >= 1.0 ? '✓' : '⚠'}`;
    }

    // ── #7 Free Cash Flow ────────────────────────────────────
    const fcfRaw = fd.freeCashflow?.raw;
    const free_cashflow = fcfRaw != null ? fmtCurrency(fcfRaw) : (fd.freeCashflow?.fmt || NA);

    // ── #8 P/E (trailing + forward) ──────────────────────────
    const peRaw = sd.trailingPE?.raw || ks.trailingPE?.raw;
    const pe_ratio = peRaw != null ? peRaw.toFixed(1) : (sd.trailingPE?.fmt || ks.trailingPE?.fmt || NA);
    const fwdPeRaw = sd.forwardPE?.raw || ks.forwardPE?.raw;
    const forward_pe = fwdPeRaw != null ? fwdPeRaw.toFixed(1) : (ks.forwardPE?.fmt || NA);

    // ── Profit Margin (existing) ──────────────────────────────
    const marginRaw = fd.profitMargins?.raw;
    const profit_margins = marginRaw != null ? fmt(marginRaw, 100, 2, '%') : (fd.profitMargins?.fmt || NA);

    // ── Earnings Growth (alias of #5 for DB compat) ──────────
    const earnings_growth = eps_growth;

    // ── Total Debt ────────────────────────────────────────────
    const totalDebtRaw = fd.totalDebt?.raw;
    const total_debt = totalDebtRaw != null ? fmtCurrency(totalDebtRaw) : (fd.totalDebt?.fmt || NA);

    // ── #11 Institutional Holding % (FII/DII proxy) ──────────
    const instRaw = mh.institutionsPercentHeld?.raw;
    const institutions_pct = instRaw != null ? fmt(instRaw, 100, 1, '%') : (mh.institutionsPercentHeld?.fmt || NA);

    // ── #12 Next Earnings Date ────────────────────────────────
    let next_earnings_date = NA;
    const earnDates = ce.earnings?.earningsDate;
    if (Array.isArray(earnDates) && earnDates.length > 0) {
      const ts = earnDates[0]?.raw;
      if (ts) {
        const d = new Date(ts * 1000);
        next_earnings_date = d.toISOString().split('T')[0]; // YYYY-MM-DD
      }
    }

    // ── Determine how many fields resolved ───────────────────
    const allFields = [
      roe, debt_to_equity, interest_coverage, revenue_growth, eps_growth,
      operating_cashflow, net_income, free_cashflow, pe_ratio, forward_pe,
      profit_margins, institutions_pct, next_earnings_date, total_debt
    ];
    const naCount = allFields.filter(f => f === NA || f === 'N/A').length;
    const fundamentals_fetch_status = naCount === 0 ? 'ok'
      : naCount >= allFields.length - 2 ? 'failed'
      : 'partial';

    return {
      roe, debt_to_equity, interest_coverage,
      revenue_growth, eps_growth,
      operating_cashflow, net_income, free_cashflow, ocf_vs_net_income,
      pe_ratio, forward_pe,
      profit_margins, earnings_growth,
      total_debt,
      institutions_pct,
      next_earnings_date,
      fundamentals_fetch_status,
    };
  } catch (err) {
    console.warn(`[Fundamentals] Failed for ${ticker}:`, err.message);
    return FAILED;
  }
}


// ──────────────────────────────────────────────
// Screener.in — Promoter Holding + Pledge % (#9 & #10)
// ──────────────────────────────────────────────
async function fetchPromoterData(ticker) {
  // Derive Screener.in company slug from NSE ticker (strip .NS suffix)
  const symbol = ticker.replace(/\.NS$/i, '').replace(/\.BO$/i, '');
  const url = `https://www.screener.in/company/${symbol}/consolidated/`;
  try {
    const res = await axios.get(url, {
      headers: {
        'User-Agent': UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.5',
      },
      timeout: 12000,
      validateStatus: s => s < 500,
    });
    const html = res.data || '';

    // Screener.in HTML: shareholding table has promoter % in a structured list
    // Pattern: "Promoters" row in the shareholders section
    const promoterMatch = html.match(/Promoters[\s\S]{0,300}?(\d{1,3}\.\d{1,2})\s*%/i);
    const pledgeMatch   = html.match(/Pledged[\s\S]{0,200}?(\d{1,3}\.\d{1,2})\s*%/i);

    return {
      promoter_holding_pct: promoterMatch ? `${promoterMatch[1]}%` : 'N/A',
      promoter_pledge_pct:  pledgeMatch   ? `${pledgeMatch[1]}%`   : 'N/A',
    };
  } catch (err) {
    console.warn(`[Promoter] Screener.in fetch failed for ${symbol}:`, err.message);
    return { promoter_holding_pct: 'N/A', promoter_pledge_pct: 'N/A' };
  }
}


// ──────────────────────────────────────────────
// Main: process one stock end-to-end
// ──────────────────────────────────────────────
async function processStock(stockConfig) {
  const { stock } = stockConfig;
  console.log(`[Stock] Processing ${stock}…`);

  // 1. Fetch & parse stock news
  const xml      = await fetchStockNews(stockConfig);
  let articles   = parseStockNews(xml, stockConfig);

  // 2. Filter by alias + date
  articles = filterByAliasAndDate(articles, stockConfig);

  // Fallback news query if strict filters returned 0 articles
  if (articles.length === 0 && stockConfig.simple) {
    console.log(`[Stock News] No direct news found for ${stock}. Trying broader fallback news query...`);
    const fallbackConfig = {
      ...stockConfig,
      query: `"${stockConfig.simple}" stock news`
    };
    const fallbackXml = await fetchStockNews(fallbackConfig);
    const fallbackArticles = parseStockNews(fallbackXml, fallbackConfig);
    articles = filterByAliasAndDate(fallbackArticles, fallbackConfig);

    if (articles.length === 0 && fallbackArticles.length > 0) {
      articles = fallbackArticles.slice(0, 3);
    }
  }

  // 3. Dedup
  articles = filterSeenHeadlines(stock, articles);

  // 4. Limit to 10
  articles = articles.slice(0, 10);

  // 5. Score sentiment
  articles = scoreSentiment(articles);

  // 6. Build news bundle
  const bundle = buildNewsBundle(articles);

  // 7. Price data with multi-layer fallbacks
  let priceData = await fetchPriceData(stock);

  if (priceData.price_status !== 'ok') {
    console.log(`[Price] v8 chart endpoint failed for ${stock}. Trying v7 quote endpoint...`);
    const quoteData = await fetchPriceFromQuote(stock);
    if (quoteData) {
      priceData = quoteData;
    }
  }

  if (priceData.price_status !== 'ok') {
    console.log(`[Price] API calls failed for ${stock}. Checking database for cached fallback price...`);
    const cachedRow = getLatestStockRow(stock);
    if (cachedRow) {
      console.log(`[Price] Found cached price for ${stock} from ${cachedRow.run_date} (Price: ₹${cachedRow.current_price})`);
      priceData = {
        current_price:          cachedRow.current_price,
        prev_close:             cachedRow.prev_close,
        pct_change_1d:          cachedRow.pct_change_1d,
        pct_change_5d:          cachedRow.pct_change_5d,
        fifty_two_week_high:    cachedRow.fifty_two_week_high,
        fifty_two_week_low:     cachedRow.fifty_two_week_low,
        distance_52w_high_pct:  cachedRow.distance_52w_high_pct,
        currency:               cachedRow.sources?.includes('USD') ? 'USD' : 'INR',
        price_status:           'cached',
      };
    }
  }

  // 8. Fetch 15-point fundamentals (Yahoo Finance)
  const fundamentals = await fetchFundamentals(stock);

  // 9. Fetch promoter data (Screener.in — graceful fallback)
  const promoterData = await fetchPromoterData(stock);

  const run_date = new Date().toISOString().split('T')[0];

  // Log summary
  console.log([
    `  ✓ ${stock}`,
    `${bundle.article_count} articles`,
    `₹${priceData.current_price} (${priceData.price_status})`,
    `ROE: ${fundamentals.roe}`,
    `D/E: ${fundamentals.debt_to_equity}`,
    `IntCov: ${fundamentals.interest_coverage}`,
    `RevGr: ${fundamentals.revenue_growth}`,
    `FCF: ${fundamentals.free_cashflow}`,
    `Promoter: ${promoterData.promoter_holding_pct}`,
    `Pledge: ${promoterData.promoter_pledge_pct}`,
    `Earnings: ${fundamentals.next_earnings_date}`,
    `[${fundamentals.fundamentals_fetch_status}]`,
  ].join(' | '));

  return {
    run_date,
    stock,
    // News
    article_count:          bundle.article_count,
    top_headline:           bundle.top_headline,
    news_text:              bundle.news_text,
    avg_sentiment:          bundle.avg_sentiment,
    sources:                bundle.sources_csv,
    // Price
    current_price:          priceData.current_price,
    pct_change_1d:          priceData.pct_change_1d,
    pct_change_5d:          priceData.pct_change_5d,
    distance_52w_high_pct:  priceData.distance_52w_high_pct,
    price_status:           priceData.price_status,
    // Fundamentals — 15 points
    roe:                    fundamentals.roe,
    debt_to_equity:         fundamentals.debt_to_equity,
    interest_coverage:      fundamentals.interest_coverage,
    revenue_growth:         fundamentals.revenue_growth,
    eps_growth:             fundamentals.eps_growth,
    operating_cashflow:     fundamentals.operating_cashflow,
    net_income:             fundamentals.net_income,
    free_cashflow:          fundamentals.free_cashflow,
    ocf_vs_net_income:      fundamentals.ocf_vs_net_income || 'N/A',
    pe_ratio:               fundamentals.pe_ratio,
    forward_pe:             fundamentals.forward_pe,
    profit_margins:         fundamentals.profit_margins,
    earnings_growth:        fundamentals.earnings_growth,
    total_debt:             fundamentals.total_debt,
    institutions_pct:       fundamentals.institutions_pct,
    next_earnings_date:     fundamentals.next_earnings_date,
    fundamentals_fetch_status: fundamentals.fundamentals_fetch_status,
    // Promoter (Screener.in)
    promoter_holding_pct:   promoterData.promoter_holding_pct,
    promoter_pledge_pct:    promoterData.promoter_pledge_pct,
    // In-memory extras for prompt builder
    _bundle:                bundle,
    _price:                 priceData,
    _fundamentals:          { ...fundamentals, ...promoterData },
  };
}

module.exports = { processStock };
