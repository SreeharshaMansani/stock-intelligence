'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { renderReportHtml } = require('../src/reportHtml');
const { assembleReport } = require('../src/evidenceReview');
const { describeTrading } = require('../src/trading');

test('original report layout shows evidence-backed sections without market-status or sources blocks', () => {
  const html = renderReportHtml([{ stock: 'INFY.NS', full_name: 'Infosys',
    trading: { price: 100, daily_change_pct: 1, five_session_change_pct: -2 },
    upcoming_events: [{ date: '2026-10-23', label: 'Board meeting: Quarterly Results' }] }],
  [{ review: 'Revenue rose.', news: 'No verified recent news.', catalysts: 'A board meeting is scheduled.',
    watch_out_for: 'Five-session prices fell.', sources: [{ link: 'https://example.com/private' }] }], '2026-09-28');
  assert.match(html, /DAILY MARKET BRIEF/);
  assert.match(html, /max-width:640px/);
  assert.match(html, /HOLDINGS AT A GLANCE/);
  assert.match(html, /<strong>Catalysts:<\/strong>/);
  assert.match(html, /<strong>Watch out for:<\/strong>/);
  assert.match(html, /2026-10-23: Board meeting: Quarterly Results/);
  assert.doesNotMatch(html, /MARKET SUMMARY|Sources:|example.com\/private/);
});

test('price dates and unverified ETF quotes are visible independently of LLM wording', () => {
  const stocks = [{ stock: 'DEMO.NS', trading: { price: 100, daily_change_pct: 1, five_session_change_pct: 2, session: '2026-11-13' } },
    { stock: 'ETF.NS', instrument_type: 'ETF', trading: { price: 20, session_status: 'QUOTE_TIMESTAMP_UNVERIFIED', session: null } },
    { stock: 'MISSING.NS', trading: { price: null } }];
  const reviews = stocks.map(() => ({ review: 'Explanation.', news: 'No verified news.', catalysts: 'None verified.', watch_out_for: 'None verified.' }));
  for (const report of [renderReportHtml(stocks, reviews, '2026-11-15'), assembleReport(stocks, reviews)]) {
    assert.match(report, /Price session: 2026-11-13 \(latest available\)/);
    assert.match(report, /Provider quote; date and time unverified/);
    assert.match(report, /Price unavailable/);
  }
  assert.equal(describeTrading(stocks[0].trading), 'RISING');
  assert.equal(describeTrading(stocks[1].trading), 'UNAVAILABLE');
});
