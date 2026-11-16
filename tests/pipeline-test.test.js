'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const runtime = require('../src/runtimeState');

function harness({ llmError = false, invalid = false, saveError = false, stateError = false,
  emailError = false, watchlistError = false, companies } = {}) {
  const calls = [], stored = new Map(), state = runtime.createMemoryStateStore();
  const stock = { stock: 'DEMO.NS', full_name: 'Demo', trading: { price: 100, daily_change_pct: 1, five_session_change_pct: 2 },
    financials: { status: 'UNAVAILABLE', facts: [] }, company_news: [] };
  const modules = {
    'node:crypto': require('node:crypto'),
    dotenv: { config() {} },
    './src/runLock': { acquireRunLock: () => { calls.push('lock'); return () => calls.push('release'); } },
    './src/watchlist': { buildStockUniverse: async () => {
      calls.push('watchlist');
      if (watchlistError) throw new Error('Watchlist unavailable');
      return companies || [{ stock: stock.stock, simple: 'Demo' }];
    } },
    './src/stock': { ...require('../src/stock'), processStock: async () => { calls.push('IndianAPI'); return stock; } },
    './src/llm': { llmIdentity: require('../src/llm').llmIdentity, llmQuotaIdentity: require('../src/llm').llmQuotaIdentity,
      validateLLMConfiguration: require('../src/llm').validateLLMConfiguration,
      generateReport: async () => { calls.push('LLM'); if (llmError) throw new Error('LLM unavailable');
        return invalid ? 'not JSON' : JSON.stringify({ companies: [{ company_id: stock.stock,
          review: [{ text: 'The latest available price was 100.', evidence: [{ field: 'price', value: 100 }] }], news: [], catalysts: [], watch_out_for: [] }] }); } },
    './src/evidenceReview': require('../src/evidenceReview'),
    './src/reportInsights': require('../src/reportInsights'),
    './src/reviewLoop': require('../src/reviewLoop'),
    './src/reportDelivery': require('../src/reportDelivery'),
    './src/email': {
      loadEmailSettings: async ({ env }) => {
        assert.equal(env.LLM_API_KEY, 'test'); calls.push('email-settings');
        if (emailError) throw new Error('Email settings required');
        return { transport: 'configured' };
      },
      createResendTransport: settings => {
        assert.equal(settings.transport, 'configured'); calls.push('email-transport');
        return async () => { calls.push('email'); return { status: 'SENT', messageId: 'configured-email' }; };
      },
    },
    './src/reportHtml': require('../src/reportHtml'),
    './src/requestBudget': require('../src/requestBudget'),
    './src/runtimeState': { ...runtime, createMongoStateStore: async () => {
      calls.push('state'); if (stateError) throw new Error('State unavailable'); return state; } },
    './src/mongo': {
      saveDailyDataToMongo: async data => {
        calls.push('MongoDB');
        if (saveError) return { ok: false, error: 'Write failed' };
        if (!stored.has(data.reportId)) stored.set(data.reportId, structuredClone(data));
        return { ok: true, insertedId: data.reportId, delivery: stored.get(data.reportId).delivery };
      },
      claimDelivery: async id => {
        calls.push('claim');
        const row = stored.get(id), claimed = row.delivery.status === 'PENDING';
        if (claimed) row.delivery = { status: 'SENDING' };
        return { claimed, delivery: row.delivery };
      },
      updateDelivery: async (id, delivery) => { calls.push('delivery'); stored.get(id).delivery = delivery; },
    },
    './src/mongoClient': { closeClient: async () => calls.push('close') },
  };
  const context = { module: { exports: {} }, require(name) { assert.ok(modules[name], name); return modules[name]; },
    process: { env: {}, argv: ['node', 'index.js'], exitCode: 0 }, console: { log() {}, error() {} } };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../index.js'), 'utf8'), context);
  return { run: options => context.module.exports.run({
    env: { LLM_MIN_INTERVAL_MS: '0', INDIAN_API_MIN_INTERVAL_MS: '0', LLM_API_KEY: 'test', LLM_BASE_URL: 'https://example.com/v1', LLM_MODEL: 'configured-model' },
    reviewLLM: async () => { calls.push('review'); return '{"approved":true,"issues":[]}'; }, ...options }),
    calls, stored, state, stock };
}

test('durable state precedes provider calls; generation and review precede approved storage', async () => {
  const h = harness(); const result = await h.run();
  assert.equal(result.stored, true);
  assert.deepEqual(h.calls, ['lock', 'watchlist', 'state', 'IndianAPI', 'LLM', 'review', 'MongoDB', 'close', 'release']);
  assert.equal(result.apiAttempts.llm, 2);
  const failed = harness({ stateError: true });
  await assert.rejects(failed.run(), /State unavailable/);
  assert.ok(!failed.calls.includes('IndianAPI'));
});

test('enabled email is configured before collection and server runs can keep the database open', async () => {
  const h = harness();
  const result = await h.run({ emailEnabled: true, closeDatabase: false });
  assert.equal(result.delivery.status, 'SENT');
  assert.deepEqual(h.calls.slice(0, 5), ['lock', 'email-settings', 'email-transport', 'watchlist', 'state']);
  assert.ok(h.calls.indexOf('MongoDB') < h.calls.indexOf('email'));
  assert.ok(!h.calls.includes('close'));
  assert.equal(h.calls.at(-1), 'release');
  const failed = harness({ emailError: true });
  await assert.rejects(failed.run({ emailEnabled: true }), /Email settings required/);
  assert.deepEqual(failed.calls, ['lock', 'email-settings', 'close', 'release']);
});

test('a missing MongoDB watchlist stops provider work and releases resources', async () => {
  const h = harness({ watchlistError: true });
  await assert.rejects(h.run(), /Watchlist unavailable/);
  assert.deepEqual(h.calls, ['lock', 'watchlist', 'close', 'release']);
});

test('dry-run skips email configuration even when email is requested', async () => {
  const h = harness({ emailError: true });
  const result = await h.run({ dryRun: true, emailEnabled: true });
  assert.equal(result.delivery.status, 'DRY_RUN');
  assert.ok(h.calls.includes('watchlist'));
  for (const operation of ['email-settings', 'email-transport', 'email', 'MongoDB', 'state']) {
    assert.ok(!h.calls.includes(operation), operation);
  }
});

test('failed or invalid generation never stores an approved report', async () => {
  for (const options of [{ llmError: true }, { invalid: true }]) {
    const h = harness(options);
    await assert.rejects(h.run());
    assert.equal(h.calls.filter(call => call === 'LLM').length, options.invalid ? 2 : 1);
    assert.ok(!h.calls.includes('MongoDB'));
    assert.deepEqual(h.calls.slice(-2), ['close', 'release']);
  }
});

test('email follows durable report storage; identical approved reruns never resend or call the LLM', async () => {
  const h = harness();
  const sendEmail = async message => {
    assert.match(message.html, /<!doctype html>/);
    assert.ok(h.stored.has(message.idempotencyKey));
    h.calls.push('email'); return { status: 'SENT', messageId: 'mail-1' };
  };
  const result = await h.run({ emailEnabled: true, sendEmail });
  assert.equal(result.delivery.status, 'SENT');
  assert.ok(h.calls.indexOf('review') < h.calls.indexOf('MongoDB'));
  assert.ok(h.calls.indexOf('MongoDB') < h.calls.indexOf('email'));
  const repeat = await h.run({ emailEnabled: true, sendEmail });
  assert.equal(repeat.reportId, result.reportId);
  assert.equal(repeat.apiAttempts.llm, 0);
  assert.equal(repeat.analysisCached, true);
  assert.equal(h.calls.filter(call => call === 'email').length, 1);
});

test('uncertain delivery is retained and never automatically resent', async () => {
  const h = harness();
  let sent = 0;
  const options = { emailEnabled: true, sendEmail: async () => { sent++; throw new Error('acceptance unknown'); } };
  await assert.rejects(h.run(options), /Reconcile provider status/);
  assert.equal([...h.stored.values()][0].delivery.status, 'UNKNOWN');
  await assert.rejects(h.run(options), /Reconcile provider status/);
  assert.equal(sent, 1);
  assert.equal(h.calls.filter(call => call === 'IndianAPI').length, 1);
});

test('a lost delivery-status write leaves SENDING and blocks a second send', async () => {
  const h = harness(); let sent = 0;
  const options = { emailEnabled: true, sendEmail: async () => { sent++; return { status: 'SENT', messageId: 'mail' }; } };
  await assert.rejects(h.run({ ...options, recordDelivery: async () => { throw new Error('lost acknowledgement'); } }));
  await assert.rejects(h.run(options), /Reconcile provider status/);
  assert.equal(sent, 1);
});

test('review rejection prevents email and approved storage', async () => {
  const h = harness();
  await assert.rejects(h.run({ reviewLLM: async () => JSON.stringify({ approved: false, issues: [
    { company_id: 'DEMO.NS', field: 'review', reason: 'Unsupported interpretation' }] }),
    emailEnabled: true, sendEmail: () => assert.fail('must not send') }), /1 correction retry/);
  assert.ok(!h.calls.includes('MongoDB'));
});

test('review failure resumes saved evidence and draft without recollection or regeneration', async () => {
  const h = harness();
  await assert.rejects(h.run({ reviewLLM: async () => { throw new Error('unavailable'); } }), error => error.code === 'AI_PENDING');
  const result = await h.run();
  assert.equal(result.evidenceResumed, true);
  assert.equal(result.apiAttempts.llm, 1);
  assert.equal(h.calls.filter(call => call === 'IndianAPI').length, 1);
  assert.equal(h.calls.filter(call => call === 'LLM').length, 1);
});

test('dry-run uses the watchlist but never initializes durable state, stores a report, or sends email', async () => {
  const h = harness();
  const result = await h.run({ dryRun: true, emailEnabled: true, sendEmail: () => assert.fail('must not send') });
  assert.equal(result.stored, false);
  assert.ok(!h.calls.includes('state'));
  assert.ok(!h.calls.includes('MongoDB'));
});

test('failed approved-report storage prevents sending and can reuse the completed analysis', async () => {
  const h = harness({ saveError: true });
  const options = { emailEnabled: true, sendEmail: () => assert.fail('must not send') };
  await assert.rejects(h.run(options), /MongoDB report write failed/);
  await assert.rejects(h.run(options), /MongoDB report write failed/);
  assert.equal(h.calls.filter(call => call === 'LLM').length, 1);
  assert.equal(h.calls.filter(call => call === 'IndianAPI').length, 1);
  assert.deepEqual(h.calls.slice(-2), ['close', 'release']);
});

test('a company collection error retains other companies with explicit missing evidence', async () => {
  const companies = [{ stock: 'FAIL.NS' }, { stock: 'DEMO.NS' }];
  const h = harness({ companies });
  const result = await h.run({
    processCompany: async company => { if (company.stock === 'FAIL.NS') throw new Error('bad company'); return h.stock; },
    callLLM: async () => JSON.stringify({ companies: companies.map(company => ({
      company_id: company.stock, review: company.stock === 'FAIL.NS' ? [] :
        [{ text: 'Latest price was 100.', evidence: [{ field: 'price', value: 100 }] }],
      news: [], catalysts: [], watch_out_for: [],
    })) }),
  });
  const report = h.stored.get(result.reportId);
  assert.equal(report.stocks.length, 2);
  assert.equal(report.stocks[0].trading.price, null);
  assert.equal(report.stocks[1].trading.price, 100);
  assert.ok(result.warnings.some(warning => warning.includes('FAIL.NS')));
});

test('a database lease held by another run stops work before API calls', async () => {
  const h = harness();
  await h.state.claim('pipeline:lease', 'another-worker', 60000);
  await assert.rejects(h.run(), /database lease/);
  assert.ok(!h.calls.includes('IndianAPI'));
});

test('a total data outage spends no LLM calls and recollects on the next run', async () => {
  const h = harness();
  await assert.rejects(h.run({ processCompany: async () => { throw new Error('provider down'); } }),
    error => error.code === 'DATA_PENDING' && error.apiAttempts.llm === 0);
  assert.ok(!h.calls.includes('LLM')); assert.ok(!h.calls.includes('MongoDB'));
  const result = await h.run();
  assert.equal(result.stored, true); assert.equal(result.evidenceResumed, false);
});

test('a new model or watchlist run cannot bypass the provider cooldown', async () => {
  const h = harness(); let called = 0;
  await assert.rejects(h.run({ callLLM: async () => {
    called++; throw { response: { status: 429, headers: { 'retry-after': '120' } } };
  } }), error => error.code === 'AI_PENDING' && error.apiAttempts.llm === 1);
  await assert.rejects(h.run({
    env: { LLM_MIN_INTERVAL_MS: '0', INDIAN_API_MIN_INTERVAL_MS: '0', LLM_API_KEY: 'test',
      LLM_BASE_URL: 'https://example.com/v1', LLM_MODEL: 'new-model' },
    callLLM: () => assert.fail('provider is cooling down'),
    reviewLLM: () => assert.fail('provider is cooling down'),
  }), error => error.reason === 'PROVIDER_COOLDOWN' && error.apiAttempts.llm === 0);
  assert.equal(called, 1);
});
