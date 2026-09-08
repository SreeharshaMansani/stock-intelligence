'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildReportPrompt, renderHtml } = require('../src/llm');
const { tradingContext, describeTrading } = require('../src/trading');

function chart() {
  return { meta: { exchangeTimezoneName: 'Asia/Kolkata' },
    timestamp: [1, 2, 3, 4, 5, 6, 7].map(n => 1700000000 + n * 86400),
    indicators: { quote: [{ close: [900, 100, 102, 104, 106, 108, 110],
      high: [999, 102, 104, 106, 108, 110, 112], low: [1, 98, 100, 102, 104, 106, 108],
      volume: [99999, 100, 200, 300, 400, 500, 600] }] } };
}

test('uses six aligned sessions and excludes older extremes from levels and volume', () => {
  const data = tradingContext(chart());
  assert.equal(data.bars.length, 6);
  assert.equal(data.daily_change_pct, 1.85);
  assert.equal(data.five_session_change_pct, 10);
  assert.equal(data.prior_five_high, 110);
  assert.equal(data.prior_five_low, 98);
  assert.equal(data.prior_five_average_volume, 300);
  assert.equal(data.volume_vs_prior_five_average, 2);
  assert.equal(describeTrading(data), 'STRENGTHENING');
});

test('missing observations do not pull older bars into the window or manufacture levels', () => {
  const raw = chart(); raw.indicators.quote[0].close[1] = null;
  raw.indicators.quote[0].low[2] = null;
  const data = tradingContext(raw);
  assert.equal(data.bars.length, 6);
  assert.equal(data.five_session_change_pct, null);
  assert.equal(data.prior_five_low, null);
  assert.equal(describeTrading(data), 'UNAVAILABLE');
});

test('zero volume is preserved and a zero baseline cannot produce an infinite ratio', () => {
  const raw = chart(); raw.indicators.quote[0].volume.fill(0);
  const data = tradingContext(raw);
  assert.equal(data.session_volume, 0);
  assert.equal(data.volume_vs_prior_five_average, null);
});

test('in-progress session is identified for partial-volume interpretation', () => {
  const raw = chart(); const now = Math.floor(Date.now() / 1000);
  raw.timestamp[6] = now - 60;
  raw.meta.currentTradingPeriod = { regular: { start: now - 120, end: now + 120 } };
  assert.equal(tradingContext(raw).session_status, 'IN_PROGRESS');
});

test('observations describe direction without assigning trading instructions', () => {
  assert.equal(describeTrading({ price: 1, daily_change_pct: -1, five_session_change_pct: -2 }), 'WEAKENING');
  assert.equal(describeTrading({ price: 1, daily_change_pct: -1, five_session_change_pct: 2 }), 'MIXED');
  assert.equal(describeTrading({ price: 1, daily_change_pct: 0, five_session_change_pct: 0 }), 'MIXED');
  assert.equal(describeTrading({}), 'UNAVAILABLE');
});

test('prompt scopes news to each stock and ignores obsolete macro news', () => {
  const stocks = [
    { stock: 'DEMO.NS', full_name: 'Demo Limited', trading: tradingContext(chart()), company_news_status: 'AVAILABLE', company_news: [{ title: 'Demo wins a material order', source: 'Example' }] },
    { stock: 'OTHER.NS', company_news_status: 'UNAVAILABLE', company_news: [] },
    { stock: 'EMPTY.NS', company_news_status: 'EMPTY', company_news: [] },
  ];
  const args = { stocks, macroMarketsText: 'Market quotes', macroNewsText: 'OBSOLETE_MACRO_HEADLINE' };
  const prompt = buildReportPrompt(args).prompt;
  assert.ok(prompt.includes('Market quotes'));
  assert.ok(!prompt.includes('OBSOLETE_MACRO_HEADLINE'));
  assert.ok(!buildReportPrompt({ ...args, stocks: [] }).prompt.includes('OBSOLETE_MACRO_HEADLINE'));
  const blocks = prompt.split('=== STOCK: ');
  assert.match(blocks[1], /Demo wins a material order/);
  assert.ok(!blocks[2].includes('Demo wins a material order'));
  assert.match(blocks[2], /COMPANY_NEWS_STATUS: UNAVAILABLE/);
  assert.match(blocks[3], /COMPANY_NEWS_STATUS: EMPTY/);
  assert.match(prompt, /OBSERVATION: STRENGTHENING/);
  assert.ok(prompt.includes('News: {'));
  assert.ok(!prompt.includes('## Possible Drivers'));
});

function card(ticker, news) {
  return '**' + ticker + '** — ₹110 (+1.85% / +10%) — **[STRENGTHENING]**\n_Session: 2026-09-04; volume: 600, 2x prior-five average_\n→ Both observed moves are positive.\nLevels: Prior-five low ₹98 and high ₹110; observed range boundaries.' + (news == null ? '' : '\nNews: ' + news);
}

test('HTML keeps different company news inside the corresponding stock cards', () => {
  const html = renderHtml('## Market Pulse\nMarket quotes summary\n## Stocks\n' + card('DEMO.NS', 'Demo won an order — Example, 2026-09-04: may increase revenue.') + '\n' + card('OTHER.NS', 'Other opened a factory — Daily, 2026-09-04: may expand capacity.'), '2026-09-05');
  const cards = html.slice(html.indexOf('DETAILED STOCK ANALYSIS'));
  const first = cards.slice(0, cards.indexOf('>OTHER.NS</a>'));
  const second = cards.slice(cards.indexOf('>OTHER.NS</a>'));
  assert.match(first, /Demo won an order/);
  assert.ok(!first.includes('Other opened a factory'));
  assert.match(second, /Other opened a factory/);
  assert.ok(!second.includes('Demo won an order'));
  assert.match(html, /Company news:/);
  assert.match(html, /Prior-five low ₹98/);
  assert.ok(!html.includes('POSSIBLE DRIVERS'));
});

test('missing news line does not consume the next stock and news HTML is escaped', () => {
  const html = renderHtml('## Stocks\n' + card('DEMO.NS') + '\n' + card('OTHER.NS', '<script>alert(1)</script>'), '2026-09-05');
  assert.match(html, /News analysis was not included/);
  assert.match(html, />OTHER.NS<\/a>/);
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;'));
});
