'use strict';
const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const { memoryDb } = require('./fixtures/memory-db');
const { REPORT_DATE, stock, draftFor, verdictFor } = require('./fixtures/pipeline-data');
const { createMongoStateStore } = require('../src/runtimeState');
const { createGmailTransport } = require('../src/email');
const { loadDailyReport, saveDailyDataToMongo, claimDelivery, updateDelivery } = require('../src/mongo');

const { run } = require('../index');

const until = Date.parse('2026-11-20T06:30:00Z');
const user = (userId, tickers) => ({
  userId, active: true, email: userId + '@example.test',
  companies: tickers.map(stock => ({ stock, simple: '', aliases: [] })),
});

async function harness() {
  const db = memoryDb();
  const now = () => until;
  const stateStore = await createMongoStateStore({ db, now });
  const attempts = { market: [], writer: 0, reviewer: 0, messages: [] };
  const loadReport = (id, userId) => loadDailyReport(id, userId, { db });
  const options = {
    stateStore, now, reportDate: REPORT_DATE, emailEnabled: true,
    env: { INDIAN_API_MIN_INTERVAL_MS: '0', LLM_MIN_INTERVAL_MS: '0' },
    async processCompany(company) {
      attempts.market.push(company.stock);
      return stock(company.stock);
    },
    async callLLM(prompt) { attempts.writer++; return JSON.stringify(draftFor(prompt)); },
    async reviewLLM(prompt) { attempts.reviewer++; return JSON.stringify(verdictFor(prompt)); },
    loadReport,
    save: report => saveDailyDataToMongo(report, { db }),
    claimEmail: (id, { userId }) => claimDelivery(id, { userId, db }),
    recordDelivery: (id, result, { userId }) => updateDelivery(id, result, { userId, db }),
    lookupRecipient: async userId => userId + '@example.test',
    async sendEmail(message) {
      attempts.messages.push(message);
      const stored = await loadReport(message.idempotencyKey, message.to.split('@')[0]);
      assert.equal(stored?.delivery.status, 'SENDING');
      assert.equal(stored.report_html, message.html);
      return 'receipt-' + attempts.messages.length;
    },
  };
  return { attempts, options, loadReport, run: (subscriber, overrides) => run(subscriber, { ...options, ...overrides }) };
}

test('one report per user and date, with isolated evidence and idempotent sends', async () => {
  const h = await harness();
  const alice = await h.run(user('alice', ['ONE.NS']));
  const bob = await h.run(user('bob', ['TWO.NS']));
  assert.deepEqual(alice.delivery, { status: 'SENT', messageId: 'receipt-1' });
  assert.deepEqual(bob.delivery, { status: 'SENT', messageId: 'receipt-2' });
  assert.notEqual(alice.reportId, bob.reportId);
  assert.equal(await h.loadReport(alice.reportId, 'bob'), null);
  assert.deepEqual(h.attempts.market, ['ONE.NS', 'TWO.NS']);
  assert.deepEqual(h.attempts.messages.map(message => [message.to, message.idempotencyKey]),
    [['alice@example.test', alice.reportId], ['bob@example.test', bob.reportId]]);
  assert.deepEqual(alice.reportJson.companies.map(row => row.company_id), ['ONE.NS']);
  assert.deepEqual(bob.reportJson.companies.map(row => row.company_id), ['TWO.NS']);

  const rerun = await h.run(user('alice', ['LATER.NS']));
  assert.equal(rerun.reportId, alice.reportId);
  assert.equal(rerun.reportResumed, true);
  assert.deepEqual(rerun.reportJson, alice.reportJson);
  assert.equal(h.attempts.market.length, 2);
  assert.equal(h.attempts.writer, 2);
  assert.equal(h.attempts.reviewer, 2);
  assert.equal(h.attempts.messages.length, 2);

  const nextDay = await h.run(user('alice', ['ONE.NS']), { reportDate: '2026-11-21' });
  assert.notEqual(nextDay.reportId, alice.reportId);
  assert.deepEqual(h.attempts.market, ['ONE.NS', 'TWO.NS', 'ONE.NS']);
  const stored = await h.loadReport(nextDay.reportId, 'alice');
  assert.equal(stored.stock_count, 1);
  assert.equal(Object.hasOwn(stored, 'stocks'), false);
});

test('reports omit the comparison with earlier reports and still show upcoming events', async () => {
  const h = await harness();
  await h.run(user('alice', ['ONE.NS']), { reportDate: '2026-11-20', emailEnabled: false });
  const result = await h.run(user('alice', ['TWO.NS']), { reportDate: '2026-11-21', emailEnabled: false });
  const stored = await h.loadReport(result.reportId, 'alice');
  for (const report of [stored.report, result.reportHtml]) {
    assert.doesNotMatch(report, /What changed since the last report/);
    assert.match(report, /Upcoming Events/);
  }
  assert.equal(Object.hasOwn(stored, 'comparison_snapshot'), false);
  assert.equal(Object.hasOwn(stored, 'report_changes'), false);
});

test('a paused watchlist is rechecked after report storage and before delivery is claimed', async () => {
  const h = await harness();
  const runResult = await h.run(user('alice', ['ONE.NS']), {
    async lookupRecipient() { return null; },
    claimEmail: assert.fail,
    sendEmail: assert.fail,
  });
  assert.equal(runResult.skipped, 'INACTIVE_OR_EMPTY');
  assert.equal(runResult.delivery.status, 'SKIPPED');
  assert.equal((await h.loadReport(runResult.reportId, 'alice')).delivery.status, 'PENDING');
});

test('oversized prompts stop before reserving a provider attempt', async t => {
  const h = await harness();
  t.mock.method(require('axios'), 'post', assert.fail);
  await assert.rejects(h.run(user('alice', ['ONE.NS']), {
    callLLM: undefined, reviewLLM: undefined,
    env: { LLM_BASE_URL: 'https://models.example.test/v1', LLM_API_KEY: 'fake-key',
      LLM_MODEL: 'writer', LLM_MAX_INPUT_CHARS: '1' },
  }), { code: 'AI_PENDING', reason: 'INPUT_LIMIT', attempts: [], apiAttempts: { indianApi: 0, llm: 0 } });
});

test('transport uncertainty is recorded and the same daily report is never resent', async () => {
  const h = await harness();
  const alice = user('alice', ['ONE.NS']);
  let calls = 0;
  let reportId;
  await assert.rejects(h.run(alice, {
    async sendEmail() { calls++; throw new Error('Timeout after submission'); },
  }), error => {
    reportId = error.reportId;
    return error.code === 'DELIVERY_UNCONFIRMED';
  });
  assert.equal((await h.loadReport(reportId, 'alice')).delivery.status, 'UNKNOWN');
  const secondSend = mock.fn(async () => { throw new Error('Unexpected send'); });
  await assert.rejects(h.run(alice, { sendEmail: secondSend }), { code: 'DELIVERY_UNCONFIRMED' });
  assert.equal(secondSend.mock.callCount(), 0);
  assert.equal(calls, 1);
  assert.equal(h.attempts.writer, 1);
});

test('a missing provider receipt records UNKNOWN and blocks another send', async () => {
  const h = await harness();
  const alice = user('alice', ['ONE.NS']);
  let calls = 0;
  const sendEmail = createGmailTransport({ GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret', GMAIL_REFRESH_TOKEN: 'test' }, {
    client: { setCredentials() {}, async getAccessToken() { return { token: "fake" }; } },
    http: { async post() { calls++; return { status: 200, data: {} }; } },
  });
  let reportId;
  await assert.rejects(h.run(alice, { sendEmail }), error => {
    reportId = error.reportId;
    return error.code === 'DELIVERY_UNCONFIRMED';
  });
  assert.equal((await h.loadReport(reportId, 'alice')).delivery.status, 'UNKNOWN');
  await assert.rejects(h.run(alice, { sendEmail }), { code: 'DELIVERY_UNCONFIRMED' });
  assert.equal(calls, 1);
});

test('a lost write acknowledgement reuses SENT while an interrupted SENDING claim blocks a second send', async () => {
  const h = await harness();
  const secondSend = mock.fn(async () => { throw new Error('Unexpected send'); });
  for (const [userId, wasWritten] of [['alice', true], ['bob', false]]) {
    const subscriber = user(userId, ['ONE.NS']);
    await assert.rejects(h.run(subscriber, {
      async recordDelivery(id, result, options) {
        if (wasWritten) await h.options.recordDelivery(id, result, options);
        throw new Error('Database acknowledgment lost');
      },
    }), { code: 'REPORT_STORAGE_FAILED' });
    if (wasWritten) {
      assert.equal((await h.run(subscriber, { sendEmail: secondSend })).delivery.status, 'SENT');
    } else {
      await assert.rejects(h.run(subscriber, { sendEmail: secondSend }), { code: 'DELIVERY_UNCONFIRMED' });
    }
  }
  assert.equal(secondSend.mock.callCount(), 0);
  assert.equal(h.attempts.messages.length, 2);
});

test('report storage failure prevents email and retry reuses the saved analysis', async () => {
  const h = await harness();
  const alice = user('alice', ['ONE.NS']);
  await assert.rejects(h.run(alice, { save: async () => ({ ok: false }), sendEmail: assert.fail }),
    { code: 'REPORT_STORAGE_FAILED' });
  assert.equal(h.attempts.messages.length, 0);
  const retried = await h.run(alice, { processCompany: assert.fail, callLLM: assert.fail, reviewLLM: assert.fail });
  assert.equal(retried.analysisCached, true);
  assert.equal(retried.evidenceResumed, true);
  assert.equal(retried.delivery.status, 'SENT');
});

test('dry run collects and reviews without consulting reports, recipients, or delivery storage', async () => {
  const h = await harness();
  const preview = await h.run(user('owner', ['ONE.NS']), {
    dryRun: true, stateStore: undefined, loadReport: assert.fail, save: assert.fail,
    lookupRecipient: assert.fail, claimEmail: assert.fail, sendEmail: assert.fail,
  });
  assert.equal(preview.stored, false);
  assert.equal(preview.delivery.status, 'DRY_RUN');
  assert.match(preview.reportHtml, /ONE\.NS/);
  assert.equal(preview.reportJson.companies[0].accepted, true);
});

test('a held database lease prevents provider work and a stopped scheduled run is deferred', async () => {
  const h = await harness();
  const subscriber = user('alice', ['ONE.NS']);
  await h.options.stateStore.claim('pipeline:lease', 'another-run', 10_000);
  await assert.rejects(h.run(subscriber, { processCompany: assert.fail }), { code: 'RUN_BUSY' });
  await h.options.stateStore.release('pipeline:lease', 'another-run');
  await assert.rejects(h.run(subscriber, { signal: AbortSignal.abort(), processCompany: assert.fail }), { code: 'RUN_DEFERRED' });
  assert.equal(h.attempts.market.length, 0);
});

test('shutdown and deadline recovery retain completed stocks and retry the interrupted company', async () => {
  for (const interruption of ['shutdown', 'deadline']) {
    const h = await harness();
    const subscriber = user('alice', ['ONE.NS', 'TWO.NS', 'THREE.NS']);
    const controller = new AbortController();
    const collected = [];
    let time = until;
    await assert.rejects(h.run(subscriber, {
      now: () => time, deadline: until + 1000, signal: controller.signal,
      async processCompany(company) {
        collected.push(company.stock);
        if (company.stock === 'TWO.NS') {
          if (interruption === 'shutdown') controller.abort();
          else time += 2000;
          return stock(company.stock, 999); // A canceled collector's result must not be retained.
        }
        return stock(company.stock);
      },
      callLLM: assert.fail, reviewLLM: assert.fail,
    }), { code: 'RUN_DEFERRED' });
    assert.deepEqual(collected, ['ONE.NS', 'TWO.NS']);
    const recovered = await h.run(subscriber, {
      now: () => time,
      async processCompany(company) { collected.push(company.stock); return stock(company.stock); },
    });
    assert.deepEqual(collected, ['ONE.NS', 'TWO.NS', 'TWO.NS', 'THREE.NS']);
    assert.equal(recovered.evidenceResumed, true);
    assert.equal(recovered.delivery.status, 'SENT');
    assert.deepEqual(recovered.reportJson.companies.map(company => company.review[0].evidence[0].value), [101, 101, 101]);
    assert.equal(h.attempts.messages.length, 1);
  }
});

test('a completed collection with no usable evidence recollects instead of retaining empty checkpoints', async () => {
  const h = await harness();
  const subscriber = user('alice', ['ONE.NS', 'TWO.NS']);
  const collected = [];
  await assert.rejects(h.run(subscriber, {
    async processCompany(company) { collected.push(company.stock); return stock(company.stock, null); },
    callLLM: assert.fail, reviewLLM: assert.fail,
  }), { code: 'DATA_PENDING' });
  const recovered = await h.run(subscriber, {
    async processCompany(company) { collected.push(company.stock); return stock(company.stock); },
  });
  assert.deepEqual(collected, ['ONE.NS', 'TWO.NS', 'ONE.NS', 'TWO.NS']);
  assert.equal(recovered.evidenceResumed, false);
  assert.equal(recovered.status, 'APPROVED');
});

test('changing the other AI provider cannot bypass a writer or reviewer cooldown for another user', async () => {
  for (const failedRole of ['writer', 'reviewer']) {
    const h = await harness();
    const env = { ...h.options.env, LLM_BASE_URL: 'https://writer.example.test/v1',
      LLM_MODEL: 'writer', LLM_API_KEY: 'writer-key', REVIEW_LLM_BASE_URL: 'https://review.example.test/v1',
      REVIEW_LLM_MODEL: 'reviewer', REVIEW_LLM_API_KEY: 'reviewer-key' };
    let failedCalls = 0;
    const rateLimit = async () => {
      failedCalls++;
      throw { response: { status: 429, headers: { 'retry-after': '120' } } };
    };
    await assert.rejects(h.run(user('alice', ['ONE.NS']), {
      env, ...(failedRole === 'writer' ? { callLLM: rateLimit } : { reviewLLM: rateLimit }),
    }), { code: 'AI_PENDING' });
    assert.equal(failedCalls, 1);
    const changed = { ...env, [failedRole === 'writer' ? 'REVIEW_LLM_API_KEY' : 'LLM_API_KEY']: 'replacement-key' };
    await assert.rejects(h.run(user('bob', ['TWO.NS']), {
      env: changed, callLLM: assert.fail, reviewLLM: assert.fail,
    }), error => error.code === 'AI_PENDING' && error.reason === 'PROVIDER_COOLDOWN' && error.apiAttempts.llm === 0);
    const resumed = await h.run(user('alice', ['ONE.NS']), { env, now: () => until + 121000 });
    assert.equal(resumed.status, 'APPROVED');
    assert.equal(resumed.llmCalls[failedRole === 'writer' ? 'generation' : 'review'], 2);
  }
});

test('an unexpired pre-deployment shared AI cooldown still prevents new provider calls', async () => {
  const h = await harness();
  const { prepareLLM } = require('../src/llm');
  const { stableHash } = require('../src/runtimeState');
  const { quotaIdentity } = prepareLLM({ env: h.options.env, generate: h.options.callLLM, review: h.options.reviewLLM });
  const key = 'provider-cooldown:' + stableHash({ service: 'LLM', providers: quotaIdentity });
  await h.options.stateStore.set(key, { retryAt: until + 120000, status: 429 }, 120000);
  await assert.rejects(h.run(user('alice', ['ONE.NS']), { callLLM: assert.fail, reviewLLM: assert.fail }),
    error => error.code === 'AI_PENDING' && error.reason === 'PROVIDER_COOLDOWN' && error.apiAttempts.llm === 0);
});

test('without Gmail sender authorization reports are saved without a delivery claim', async () => {
  const h = await harness();
  const result = await h.run(user('alice', ['ONE.NS']), { sendEmail: undefined, claimEmail: assert.fail });
  assert.equal(result.stored, true);
  assert.equal(result.storageOnly, true);
  assert.equal(result.delivery.status, 'DISABLED');
});
