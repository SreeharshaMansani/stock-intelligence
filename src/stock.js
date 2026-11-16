'use strict';
const { fetchIndianCompany } = require('./indianApi');

async function processStock(config, options = {}) {
  const result = await fetchIndianCompany(config, options);
  const trading = result.trading || { source: 'IndianAPI', session: null, price: null,
    daily_change_pct: null, five_session_change_pct: null, bars: [] };
  const warnings = [...(result.financials?.warnings || [])];
  if (result.diagnostic) warnings.push(result.diagnostic);
  if (trading.price == null) warnings.push('Daily price history unavailable');
  if (trading.five_session_change_pct == null) warnings.push('Five-session comparison unavailable');
  const stock = {
    stock: config.stock, ticker: config.stock, full_name: config.simple || config.stock,
    instrument_type: result.instrument_type || 'UNKNOWN',
    diagnostic_code: result.diagnostic_code || null,
    data_sources: { price: 'IndianAPI', news: 'IndianAPI', financials: 'IndianAPI', diagnostics: warnings,
      cache: result.cache_info || [] },
    price: { current_price: trading.price, currency: 'INR', status: trading.price == null ? 'unavailable' : 'ok' },
    trading, financials: result.financials,
    company_news: result.articles,
    upcoming_events: result.events || [],
    company_news_status: result.diagnostic ? 'UNAVAILABLE' : result.articles.length ? 'AVAILABLE' : 'EMPTY',
    quality_gate: { status: warnings.length ? 'PARTIAL' : 'PASS', has_price: trading.price != null, warnings },
    timestamps: { collected_at: new Date().toISOString() },
  };
  console.log(`[Stock] ${stock.stock}: price ${trading.price ?? 'unavailable'}, financial facts ${result.financials?.facts?.length || 0}, news ${result.articles.length}`);
  return stock;
}
function unavailableStock(config) {
  return { stock: config.stock, ticker: config.stock, full_name: config.simple || config.stock,
    instrument_type: 'UNKNOWN', trading: { price: null, daily_change_pct: null, five_session_change_pct: null, bars: [] },
    financials: { status: 'UNAVAILABLE', facts: [], warnings: ['Company collection failed'] },
    company_news: [], upcoming_events: [], company_news_status: 'UNAVAILABLE',
    quality_gate: { status: 'PARTIAL', has_price: false, warnings: ['Company collection failed'] } };
}
module.exports = { processStock, unavailableStock };
