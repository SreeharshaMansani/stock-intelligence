'use strict';
const { fetchIndianCompany } = require('./indianApi');

async function processStock(config, options = {}) {
  const result = await fetchIndianCompany(config, options);
  const trading = result.trading || { source: 'IndianAPI', session: null, price: null,
    daily_change_pct: null, five_session_change_pct: null };
  const warnings = new Set(result.financials?.warnings || []);
  if (result.diagnostic) warnings.add(result.diagnostic);
  if (trading.price == null) warnings.add('Daily price history unavailable');
  else if (trading.daily_change_pct == null) warnings.add('Daily comparison unavailable');
  if (trading.five_session_change_pct == null) warnings.add('Five-session comparison unavailable');
  const stock = {
    stock: config.stock, full_name: config.simple || config.stock,
    instrument_type: result.instrument_type || 'UNKNOWN',
    trading, financials: result.financials,
    company_news: result.articles,
    upcoming_events: result.events || [],
    quality_gate: { warnings: [...warnings], diagnostic_code: result.diagnostic_code },
  };
  console.log(`[Stock] ${stock.stock}: price ${trading.price ?? 'unavailable'}, financial facts ${result.financials?.facts?.length || 0}, news ${result.articles.length}` +
    (stock.quality_gate.diagnostic_code ? `, diagnostic ${stock.quality_gate.diagnostic_code}` : ''));
  return stock;
}
function unavailableStock(config) {
  return { stock: config.stock, full_name: config.simple || config.stock,
    instrument_type: 'UNKNOWN', trading: { price: null, daily_change_pct: null, five_session_change_pct: null },
    financials: { status: 'UNAVAILABLE', facts: [], warnings: ['Company collection failed'] },
    company_news: [], upcoming_events: [],
    quality_gate: { warnings: ['Company collection failed'] } };
}
module.exports = { processStock, unavailableStock };
