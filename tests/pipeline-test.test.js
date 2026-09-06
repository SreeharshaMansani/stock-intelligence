'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function harness(options = {}) {
  const calls = [];
  const logs = [];
  const stock = { stock: 'DEMO.NS', price: { current_price: 100 }, quality_gate: { status: 'PASS', warnings: [] } };
  const modules = {
    dotenv: { config() {} },
    'node-cron': { schedule() {} },
    fs: { mkdirSync() {}, writeFileSync() { calls.push('local archive'); if (options.localError) throw new Error('Disk full'); } },
    path,
    './src/watchlist': { buildStockUniverse: async () => { calls.push('stocks'); return [{ stock: 'DEMO.NS' }]; } },
    './src/config': { loadConfig: async () => { calls.push('config'); if (options.configError) throw new Error('Config unavailable'); } },
    './src/macro': {
      fetchMacroMarkets: async () => { calls.push('markets'); return { macro_status: options.macroError ? 'failed' : 'ok', macro_markets_text: 'Markets' }; },
      fetchMacroNews: async () => { calls.push('news'); return { macro_news_text: 'News' }; },
    },
    './src/stock': { processStock: async () => { calls.push('process stock'); return options.stock || stock; } },
    './src/llm': {
      buildReportPrompt: () => { calls.push('prompt'); return { prompt: 'Prompt', _degraded: false }; },
      generateReport: async () => { calls.push('LLM'); if (options.llmError) throw new Error('LLM unavailable'); return 'Fresh report'; },
      renderHtml: () => { calls.push('render'); return '<html>Fresh report</html>'; },
    },
    './src/mongo': { saveDailyDataToMongo: async () => { calls.push('MongoDB archive'); return options.archiveError ? { ok: false, error: 'Write failed' } : { ok: true }; } },
    './src/email': { sendReport: async (html, subject) => {
      calls.push('email');
      if (!options.configError) assert.match(subject, /\[LOCAL TEST\]/);
      if (options.emailError) throw new Error('Email rejected');
    } },
    './src/mongoClient': { closeClient: async () => calls.push('close') },
  };
  const context = {
    require(name) { assert.ok(modules[name], `Unexpected dependency: ${name}`); return modules[name]; },
    // Avoid auto-running the CLI; call run() below with the same test flag.
    process: { argv: ['node', 'index.js', '--test', ...(options.dryRun ? ['--dry-run'] : [])], env: {}, exitCode: 0, exit() { throw new Error('Unexpected exit'); } },
    console: Object.fromEntries(['log', 'warn', 'error'].map(level => [level, (...args) => logs.push(args.join(' '))])),
    setTimeout,
  };
  let source = fs.readFileSync(path.resolve(__dirname, '../index.js'), 'utf8');
  source = source.slice(0, source.indexOf('// Entry — run now or via cron'));
  vm.runInNewContext(source, context);
  return { run: () => context.run(), calls, logs, process: context.process };
}

test('full test runs stocks through fresh generation, both archives, and email', async () => {
  const h = harness(); await h.run();
  assert.deepEqual(h.calls, ['config', 'stocks', 'markets', 'news', 'process stock', 'prompt', 'LLM', 'render', 'local archive', 'local archive', 'MongoDB archive', 'email', 'close']);
  assert.ok(h.logs.includes('[Pipeline Test] PASS'));
  assert.equal(h.process.exitCode, 0);
});

test('incomplete trading data produces warnings without failing an available-price run', async () => {
  const h = harness({ stock: { stock: 'DEMO.NS', price: { current_price: 100 }, quality_gate: { status: 'PARTIAL', warnings: ['Volume comparison unavailable'] } } });
  await h.run(); assert.ok(h.logs.includes('[Pipeline Test] WARN')); assert.equal(h.process.exitCode, 0);
});

test('caught source, LLM, archive, and email failures cannot produce a passing test', async () => {
  for (const options of [
    { macroError: true }, { llmError: true }, { localError: true }, { archiveError: true }, { emailError: true },
    { stock: { stock: 'DEMO.NS', price: { current_price: null }, quality_gate: { status: 'PARTIAL', warnings: ['Price missing'] } } },
  ]) {
    const h = harness(options); await h.run();
    assert.equal(h.process.exitCode, 1);
    assert.ok(h.logs.includes('[Pipeline Test] FAIL'));
    assert.ok(h.calls.includes('email'));
    assert.equal(h.calls.at(-1), 'close');
  }
});

test('fatal configuration failures propagate and close the database connection', async () => {
  const h = harness({ configError: true });
  await assert.rejects(h.run(), /Config unavailable/);
  assert.ok(h.logs.includes('[Pipeline Test] FAIL'));
  assert.equal(h.calls.at(-1), 'close');
});

test('a dry-run cannot be mistaken for a full email test', async () => {
  const h = harness({ dryRun: true });
  await assert.rejects(h.run(), /without --dry-run/);
  assert.equal(h.calls.length, 0);
});
