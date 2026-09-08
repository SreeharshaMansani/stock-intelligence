'use strict';
// 4-Stage Per-Stock Processing: Collect -> Normalize -> Metrics -> Quality Assessment

const axios = require('axios');
const { tradingContext } = require('./trading');
const { fetchCompanyNews } = require('./companyNews');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
// Verified provider symbols; retain the configured key for holdings and report history.
const SYMBOL_CORRECTIONS = {
  'TATASILV.NS': 'TATSILV.NS',
  'SHAKTIPR.NS': 'SHAKTIPR.BO',
};
function resolveTicker(ticker) {
  const symbol = ticker.trim().toUpperCase();
  return SYMBOL_CORRECTIONS[symbol] || symbol;
}

async function requestData(url, options = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await axios.get(url, { ...options, validateStatus: () => true });
      if (response.status >= 200 && response.status < 300) return response;
      const error = new Error(`HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    } catch (error) {
      const retryable = !error.status || error.status === 429 || error.status >= 500;
      if (!retryable || attempt === 2) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
    }
  }
}

function sourceFailure(source, result, value) {
  if (result.status === 'rejected') {
    const error = result.reason;
    return `${source}: ${error.status ? `HTTP ${error.status}` : (error.code || 'network error')}${error.status === 404 ? ' (symbol not found)' : ''}`;
  }
  if (!value) return `${source}: empty or unavailable provider data`;
  return null;
}

async function collectRawStockData(stockConfig) {
  const resolvedTicker = resolveTicker(stockConfig.stock);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(resolvedTicker)}?interval=1d&range=1mo`;
  const [result, newsResult] = await Promise.allSettled([
    requestData(url, { headers: { 'User-Agent': UA }, timeout: 25000 }),
    fetchCompanyNews(stockConfig),
  ]);
  const rawChart = result.status === 'fulfilled' ? result.value.data?.chart?.result?.[0] : null;
  const news = newsResult.status === 'fulfilled' ? newsResult.value : { articles: [], diagnostic: 'Company news: collection failed' };
  return {
    stockConfig, rawChart, resolvedTicker, news: news.articles,
    newsStatus: news.diagnostic ? 'UNAVAILABLE' : news.articles.length ? 'AVAILABLE' : 'EMPTY',
    diagnostics: [sourceFailure('Yahoo price', result, rawChart), news.diagnostic].filter(Boolean),
  };
}

function normalizeStockData({ stockConfig, rawChart, resolvedTicker, diagnostics, news, newsStatus }) {
  const meta = rawChart?.meta || {};
  const trading = tradingContext(rawChart);
  return {
    stock: stockConfig.stock,
    ticker: stockConfig.stock,
    full_name: meta.longName || stockConfig.simple || meta.shortName || null,
    resolved_ticker: resolvedTicker,
    data_sources: { price: 'Yahoo Finance', news: 'Google News RSS', diagnostics },
    price: {
      current_price: trading.price,
      currency: meta.currency || 'INR',
      status: trading.price != null ? 'ok' : 'unavailable',
    },
    trading,
    company_news: news,
    company_news_status: newsStatus || (news?.length ? 'AVAILABLE' : 'EMPTY'),
    timestamps: { collected_at: new Date().toISOString() },
  };
}

function assessDataQuality(stock) {
  const trading = stock.trading;
  const warnings = [...stock.data_sources.diagnostics];
  if (trading.price == null) warnings.push('Price data missing');
  if (trading.daily_change_pct == null) warnings.push('Daily price change unavailable');
  if (trading.five_session_change_pct == null) warnings.push('Five-session price change unavailable');
  if ([trading.session_high, trading.session_low, trading.prior_five_high, trading.prior_five_low].some(value => value == null)) {
    warnings.push('Trading range data incomplete');
  }
  if (trading.session_volume == null || trading.volume_vs_prior_five_average == null) warnings.push('Volume comparison unavailable');
  return {
    ...stock,
    quality_gate: {
      status: warnings.length ? 'PARTIAL' : 'PASS',
      has_price: trading.price != null,
      warnings,
    },
  };
}

async function processStock(stockConfig) {
  try {
    const raw = await collectRawStockData(stockConfig);
    const stock = assessDataQuality(normalizeStockData(raw));
    console.log(`  ✓ ${stock.stock}: Price ₹${stock.price.current_price ?? 'N/A'} | Quality: ${stock.quality_gate.status}`);
    return stock;
  } catch (err) {
    console.error(`  ✗ Error processing ${stockConfig.stock}:`, err.message);
    return {
      stock: stockConfig.stock,
      ticker: stockConfig.stock,
      full_name: stockConfig.simple || null,
      price: { current_price: null, status: 'failed' },
      trading: tradingContext(null),
      company_news: [],
      company_news_status: 'UNAVAILABLE',
      quality_gate: { status: 'DEGRADED', has_price: false, warnings: [`Fatal collection failure: ${err.message}`] },
    };
  }
}

module.exports = { resolveTicker, collectRawStockData, normalizeStockData, assessDataQuality, processStock };
