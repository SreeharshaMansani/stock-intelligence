'use strict';
const { describeTrading } = require('./trading');
const { safeUrl } = require('./newsEvidence');

function prepareStocks(stocks) {
  return stocks.map(stock => {
    const trading = { ...stock.trading };
    for (const field of ['price', 'daily_change_pct', 'five_session_change_pct']) {
      if (typeof trading[field] !== 'number' || !Number.isFinite(trading[field]) ||
          (field === 'price' && trading[field] <= 0)) trading[field] = null;
    }
    const unique = (rows, id) => {
      const seen = new Set();
      return (rows || []).filter(row => {
        if (!row || row.company_id !== stock.stock || !row[id] || seen.has(row[id]) ||
            typeof row.text !== 'string' || !row.text.trim() || !safeUrl(row.link)) return false;
        seen.add(row[id]); return true;
      });
    };
    const facts = stock.financials?.status === 'AVAILABLE' ? unique(stock.financials.facts, 'evidence_id') : [];
    const direction = describeTrading(trading);
    const observations = [];
    const metrics = [...new Set(facts.map(f => f.metric).filter(Boolean))];
    for (const metric of metrics) {
      const points = facts.filter(f => f.metric === metric && Number.isFinite(f.value) &&
        /^\d{4}-\d{2}-\d{2}$/.test(f.period)).sort((a, b) => b.period.localeCompare(a.period));
      const [current, previous] = points;
      if (!previous || current.unit !== previous.unit ||
          Number(current.period.slice(0, 4)) - Number(previous.period.slice(0, 4)) !== 1 ||
          current.period.slice(4) !== previous.period.slice(4)) continue;
      observations.push({ metric, direction: current.value > previous.value ? 'INCREASED' : current.value < previous.value ? 'DECREASED' : 'UNCHANGED',
        current_period: current.period, previous_period: previous.period,
        evidence_ids: [current.evidence_id, previous.evidence_id] });
    }
    return { ...stock, trading,
      financials: { ...stock.financials, status: stock.instrument_type === 'ETF' ? 'NOT_APPLICABLE' : facts.length ? 'AVAILABLE' : 'UNAVAILABLE', facts },
      company_news: unique(stock.company_news, 'article_id'), upcoming_events: unique(stock.upcoming_events, 'event_id'),
      insights: { price_momentum: direction === 'RISING' ? 'STRENGTHENING' : direction === 'FALLING' ? 'WEAKENING' : direction,
        price_basis: ['daily_change_pct', 'five_session_change_pct'], financial_observations: observations,
        financial_health: stock.instrument_type === 'ETF'
          ? { status: 'NOT_APPLICABLE', reason: 'Operating-company financial health does not apply to an ETF.' }
          : { status: 'NOT_ASSESSED', reason: 'Financial observations alone do not establish overall company health; no sector-specific health rubric is configured.' } } };
  });
}
module.exports = { prepareStocks };
