'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function loadStock(get, fetchCompanyNews = async () => ({ articles: [], diagnostic: null })) {
  const context = { module: { exports: {} }, require: name => name === './trading' ? require('../src/trading')
    : name === './companyNews' ? { fetchCompanyNews } : ({ get }), console,
    setTimeout: callback => { callback(); } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/stock.js'), 'utf8'), context);
  return context.module.exports;
}

function mockProvider(chartGet) {
  return async (url) => {
    assert.ok(url.includes('/chart/'), `Unexpected non-trading request: ${url}`);
    return chartGet(url);
  };
}

function chartResponse(price = 38) {
  return { status: 200, data: { chart: { result: [{
    meta: { regularMarketPrice: price, longName: 'Company Limited' },
    timestamp: Array.from({ length: 6 }, (_, i) => 1700000000 + i * 86400),
    indicators: { quote: [{ close: Array(6).fill(price), high: Array(6).fill(price + 1),
      low: Array(6).fill(price - 1), volume: Array(6).fill(100) }] },
  }] } } };
}

test('verified symbols resolve without guessing the ambiguous power company', () => {
  const stock = loadStock();
  assert.equal(stock.resolveTicker(' tatasilv.ns '), 'TATSILV.NS');
  assert.equal(stock.resolveTicker('SHAKTIPR.NS'), 'SHAKTIPR.BO');
  assert.equal(stock.resolveTicker('RPPOWER.NS'), 'RPPOWER.NS');
});

test('temporary failures retry and a complete trading window passes without non-trading requests', async () => {
  let attempts = 0;
  const stock = loadStock(mockProvider(() => {
    if (++attempts < 3) return { status: 429 };
    return chartResponse();
  }));
  const result = await stock.processStock({ stock: 'OLAELEC.NS' });
  assert.equal(attempts, 3);
  assert.equal(result.price.current_price, 38);
  assert.equal(result.quality_gate.status, 'PASS');
  assert.equal(result.full_name, 'Company Limited');
  assert.equal(result.fundamentals, undefined);
  assert.equal(result.news, undefined);
  assert.deepEqual(result.company_news, []);
});

test('company headlines remain separate from trading calculations', async () => {
  const articles = [{ title: 'Company wins a material order', source: 'Example', published_at: null, link: null }];
  const result = await loadStock(mockProvider(() => chartResponse()), async () => ({ articles, diagnostic: null }))
    .processStock({ stock: 'DEMO.NS', simple: 'Demo Limited' });
  assert.equal(result.quality_gate.status, 'PASS');
  assert.equal(result.trading.price, 38);
  assert.deepEqual(result.company_news, articles);
});

test('invalid symbols do not retry and identify the source failure', async () => {
  let attempts = 0;
  const stock = loadStock(mockProvider(() => { attempts++; return { status: 404 }; }));
  const result = await stock.processStock({ stock: 'INVALID.NS' });
  assert.equal(attempts, 1);
  assert.equal(result.price.current_price, null);
  assert.ok(result.quality_gate.warnings.includes('Yahoo price: HTTP 404 (symbol not found)'));
});

test('ETF correction preserves configured identity and uses trading-only quality checks', async () => {
  const stock = loadStock(mockProvider(url => {
    assert.ok(url.includes('/TATSILV.NS?'));
    return chartResponse(22);
  }));
  const result = await stock.processStock({ stock: 'TATASILV.NS' });
  assert.equal(result.stock, 'TATASILV.NS');
  assert.equal(result.resolved_ticker, 'TATSILV.NS');
  assert.equal(result.quality_gate.status, 'PASS');
});

test('missing latest bar stays unavailable even if quote metadata has a price', async () => {
  const response = chartResponse();
  response.data.chart.result[0].indicators.quote[0].close[5] = null;
  const stock = loadStock(mockProvider(() => response));
  const result = await stock.processStock({ stock: 'DEMO.NS' });
  assert.equal(result.price.current_price, null);
  assert.equal(result.trading.price, null);
  assert.equal(result.quality_gate.status, 'PARTIAL');
});

test('missing volume produces a useful warning without hiding the available price', async () => {
  const response = chartResponse();
  response.data.chart.result[0].indicators.quote[0].volume[0] = null;
  const result = await loadStock(mockProvider(() => response)).processStock({ stock: 'DEMO.NS' });
  assert.equal(result.price.current_price, 38);
  assert.ok(result.quality_gate.warnings.includes('Volume comparison unavailable'));
});

test('network failures stay bounded and expose their code', async () => {
  let attempts = 0;
  const stock = loadStock(mockProvider(() => {
    attempts++;
    throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
  }));
  const result = await stock.processStock({ stock: 'JPPOWER.NS' });
  assert.equal(attempts, 3);
  assert.ok(result.quality_gate.warnings.includes('Yahoo price: ETIMEDOUT'));
});
