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

test('stock prompt excludes obsolete inputs, includes company news separately, and preserves macro content', () => {
  const item = { stock: 'DEMO.NS', trading: tradingContext(chart()),
    fundamentals: { secret: 'FUNDAMENTAL_SENTINEL' }, news: [{ title: 'NEWS_SENTINEL' }],
    metrics: { old: 'LONG_HISTORY_SENTINEL' }, company_news: [{ title: 'MATERIAL_EVENT', source: 'Example' }] };
  const args = { stocks: [item], macroMarketsText: 'Original macro markets', macroNewsText: 'Original macro news' };
  const prompt = buildReportPrompt(args).prompt;
  for (const text of ['FUNDAMENTAL_SENTINEL', 'NEWS_SENTINEL', 'LONG_HISTORY_SENTINEL', 'Required action:', 'DECISION_MODEL']) assert.ok(!prompt.includes(text));
  assert.ok(prompt.includes('Original macro markets\n\nOriginal macro news'));
  assert.ok(prompt.includes('COMPANY_NEWS: [{"title":"MATERIAL_EVENT","source":"Example"}]'));
  assert.ok(prompt.includes('## Possible Drivers'));
  assert.match(prompt, /OBSERVATION: STRENGTHENING/);
  assert.equal(buildReportPrompt({ ...args, stocks: [{ ...item, fundamentals: {}, news: [] }] }).prompt, prompt);
});

test('HTML presents descriptive observations, session context, levels, and separate possible drivers', () => {
  const html = renderHtml('## Market Pulse\nOriginal macro summary\n## Stocks\n**DEMO.NS** — ₹110 (+1.85% / +10%) — **[STRENGTHENING]**\n_Session: 2026-09-04; volume: 600, 2x prior-five average_\n→ Both observed moves are positive.\nLevels: Prior-five low ₹98 and high ₹110; observed range boundaries.\n## Possible Drivers\n- **DEMO.NS** — Won a material order — Example: may affect near-term business activity.', '2026-09-05');
  assert.match(html, /Original macro summary/);
  assert.match(html, /STRENGTHENING/);
  assert.match(html, /Levels to watch:/);
  assert.match(html, /Prior-five low ₹98/);
  assert.match(html, /POSSIBLE DRIVERS/);
  assert.match(html, /Won a material order/);
  assert.ok(!/>BUY<|>HOLD<|>SELL<|Catalyst:|DECISION HEATMAP/.test(html));
});
