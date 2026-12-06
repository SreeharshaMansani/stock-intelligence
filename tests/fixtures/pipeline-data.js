'use strict';

const REPORT_DATE = '2026-11-20';

function stock(ticker, price = 101) {
  return {
    stock: ticker,
    full_name: ticker,
    instrument_type: 'EQUITY',
    trading: { price, session: REPORT_DATE, daily_change_pct: 1, five_session_change_pct: 3 },
    financials: { status: 'UNAVAILABLE', facts: [] },
    company_news: [],
    upcoming_events: [],
    quality_gate: { warnings: [] },
  };
}

function JSONAfter(prompt, marker) {
  const line = prompt.split('\n' + marker + ':\n')[1]?.split('\n')[0];
  if (!line) throw new Error('Missing prompt marker: ' + marker);
  return JSON.parse(line);
}

function draftFor(prompt, text = company => 'The verified price is ' + company.market.price + '.') {
  return {
    companies: JSONAfter(prompt, 'EVIDENCE_JSON').map(company => ({
      company_id: company.company_id,
      review: [{ text: text(company), evidence: [{ field: 'price', value: company.market.price }] }],
      news: [], catalysts: [], watch_out_for: [],
    })),
  };
}

function verdictFor(prompt, issuesFor = () => []) {
  return {
    companies: JSONAfter(prompt, 'REVIEW_INPUT_JSON').candidate.companies.map(company => {
      const issues = issuesFor(company);
      return { company_id: company.company_id, accepted: issues.length === 0, issues };
    }),
  };
}

module.exports = { REPORT_DATE, stock, JSONAfter, draftFor, verdictFor };
