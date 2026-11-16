'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRequestBudget } = require('../src/requestBudget');
const { createMemoryStateStore } = require('../src/runtimeState');
const { llmQuotaIdentity } = require('../src/llm');

function setup() {
  let time = 0;
  const store = createMemoryStateStore({ now: () => time });
  const budget = (identity = 'IndianAPI') => createRequestBudget({ limit: 4, now: () => time,
    random: () => 0, sleep: async ms => { time += ms; },
    cooldown: { store, identity } });
  return { budget, store, advance: ms => { time += ms; } };
}

test('provider quota cooldown persists across new runs without extending its deadline', async () => {
  const h = setup(); let calls = 0;
  await assert.rejects(h.budget().run(async () => {
    calls++; throw { response: { status: 429, headers: { 'retry-after': '120' } } };
  }));
  h.advance(30000);
  const second = h.budget();
  await assert.rejects(second.run(() => assert.fail('cooldown')), error => {
    assert.equal(error.code, 'PROVIDER_COOLDOWN'); assert.equal(error.retryAt, 120000);
    assert.equal(error.retryAfterMs, 90000); return true;
  });
  assert.equal(second.used, 0);
  h.advance(90001);
  await h.budget().run(async () => { calls++; });
  assert.equal(calls, 2);
});

test('short Retry-After still permits the existing bounded retry after the cooldown expires', async () => {
  const h = setup(); let calls = 0;
  await h.budget().run(async () => {
    if (++calls === 1) throw { response: { status: 429, headers: { 'retry-after': '3' } } };
    return 'ok';
  });
  assert.equal(calls, 2);
});

test('authentication and repeated transient failures pause later runs without blocking other services', async () => {
  for (const status of [401, 503]) {
    const h = setup(); let calls = 0;
    await assert.rejects(h.budget().run(async () => { calls++; throw { response: { status } }; }));
    await assert.rejects(h.budget().run(() => assert.fail('same provider must wait')), error => error.code === 'PROVIDER_COOLDOWN');
    await h.budget('unrelated-provider').run(async () => 'ok');
    assert.equal(calls, status === 401 ? 1 : 2);
    h.advance(60001);
    await h.budget().run(async () => 'recovered');
  }
});

test('LLM model changes share the quota scope and credentials never appear in saved cooldown records', async () => {
  const env = { LLM_BASE_URL: 'https://example.com/v1', LLM_API_KEY: 'test-secret', LLM_MODEL: 'model-a' };
  const identity = llmQuotaIdentity(env);
  assert.equal(identity, llmQuotaIdentity({ ...env, LLM_MODEL: 'model-b', REVIEW_LLM_MODEL: 'model-c' }));
  assert.equal(identity, llmQuotaIdentity({ ...env, LLM_BASE_URL: 'https://example.com/v1/chat/completions' }));
  assert.notEqual(identity, llmQuotaIdentity({ ...env, LLM_API_KEY: 'replacement-key' }));
  const saved = [];
  const budget = createRequestBudget({ limit: 4, now: () => 0,
    cooldown: { identity, store: { get: async () => null, set: async (...args) => saved.push(args) } } });
  await assert.rejects(budget.run(async () => { throw { response: { status: 401 }, message: 'test-secret' }; }));
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0][1], { retryAt: 60000, status: 401, reason: 'PROVIDER_AUTH_ERROR' });
  assert.ok(!JSON.stringify(saved).includes('test-secret'));
});

test('cooldown storage failures stop network work instead of silently treating it as available', async () => {
  const cooldown = { identity: 'test', store: { get: async () => { throw new Error('state down'); } } };
  const budget = createRequestBudget({ limit: 4, cooldown });
  await assert.rejects(budget.run(() => assert.fail('no durable state')), /state down/);
  assert.equal(budget.used, 0);
});
