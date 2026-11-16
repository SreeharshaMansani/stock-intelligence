'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createTriggerRunner } = require('../src/triggerRunner');
const { createMemoryStateStore } = require('../src/runtimeState');
const success = { stored: true, reportId: 'report-1', delivery: { status: 'SENT', messageId: 'mail-1' }, apiAttempts: { llm: 2, indianApi: 6 } };
function fixture(execute, options = {}) {
  let time = Date.parse('2026-11-16T01:30:00Z');
  const now = () => time, store = createMemoryStateStore({ now });
  const runner = createTriggerRunner({ store, execute, now, ...options });
  return { runner, store, now, advance: ms => { time += ms; } };
}

test('concurrent and later cron requests start one report, including after server recreation', async () => {
  let calls = 0, finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const { runner, store, now } = fixture(async () => { calls++; return pending; });
  const [first, simultaneous] = await Promise.all([runner.trigger(), runner.trigger()]);
  assert.equal(first.status, 'ACCEPTED'); assert.equal(first.date, '2026-11-16');
  assert.equal(simultaneous.status, 'BUSY'); assert.equal(calls, 1);
  assert.equal((await runner.trigger()).status, 'RUNNING');
  assert.equal((await runner.status()).status, 'RUNNING');
  finish(success); await runner.waitForIdle();
  assert.equal((await runner.trigger()).status, 'COMPLETE');
  const restarted = createTriggerRunner({ store, now, execute: () => assert.fail('complete day must not rerun') });
  const completed = await restarted.trigger();
  assert.equal(completed.reportId, 'report-1'); assert.equal(completed.attempts, 1);
  assert.deepEqual(completed.apiAttempts, { llm: 2, indianApi: 6 });
  assert.equal(calls, 1);
});

test('pending provider work respects cooldown and can resume at the next trigger', async () => {
  let calls = 0;
  const h = fixture(async () => {
    if (++calls === 1) throw Object.assign(new Error('private-provider-response'), {
      code: 'AI_PENDING', retryAt: h.now() + 120000, apiAttempts: { llm: 2, indianApi: 3 },
    });
    return success;
  });
  await h.runner.trigger(); await h.runner.waitForIdle();
  assert.equal((await h.runner.status()).status, 'AI_PENDING');
  assert.equal((await h.runner.trigger()).status, 'DEFERRED'); assert.equal(calls, 1);
  assert.ok(!JSON.stringify(await h.runner.status()).includes('private-provider-response'));
  h.advance(120001);
  assert.equal((await h.runner.trigger()).status, 'ACCEPTED');
  await h.runner.waitForIdle();
  assert.equal((await h.runner.status()).status, 'COMPLETE'); assert.equal(calls, 2);
});

test('daily retry cap prevents repeated failure calls and resets on the next report date', async () => {
  let calls = 0;
  const h = fixture(async () => { calls++; throw new Error('private failure'); });
  for (let attempt = 1; attempt <= 3; attempt++) {
    const accepted = await h.runner.trigger(); assert.equal(accepted.attempts, attempt);
    await h.runner.waitForIdle(); h.advance(60001);
  }
  assert.equal((await h.runner.trigger()).status, 'ATTEMPT_LIMIT'); assert.equal(calls, 3);
  h.advance(86400000);
  const next = await h.runner.trigger(); assert.equal(next.status, 'ACCEPTED'); assert.equal(next.attempts, 1);
  await h.runner.waitForIdle(); assert.equal(calls, 4);
});

test('rejected analysis and uncertain mail remain terminal for the scheduled day', async () => {
  for (const code of ['REVIEW_EXHAUSTED', 'DELIVERY_UNCONFIRMED']) {
    let calls = 0;
    const h = fixture(async () => { calls++; throw Object.assign(new Error('stop'), { code }); });
    await h.runner.trigger(); await h.runner.waitForIdle(); h.advance(3600000);
    assert.equal((await h.runner.trigger()).status, code === 'REVIEW_EXHAUSTED' ? 'REJECTED' : code);
    assert.equal(calls, 1);
  }
  const h = fixture(async () => ({ stored: true, delivery: { status: 'UNKNOWN' } }));
  await h.runner.trigger(); await h.runner.waitForIdle();
  assert.equal((await h.runner.status()).status, 'DELIVERY_UNCONFIRMED');
});

test('failed durable admission starts no work and releases both claims', async () => {
  const h = fixture(() => assert.fail('must persist before execute'));
  h.store.set = async () => { throw new Error('state unavailable'); };
  await assert.rejects(h.runner.trigger(), /state unavailable/);
  assert.equal(await h.store.get('trigger:execution'), null);
  assert.equal(await h.store.get('trigger:admission'), null);
});

test('lost final daily status requires reconciliation instead of restarting a sent report', async () => {
  let calls = 0;
  const h = fixture(async () => { calls++; return success; });
  const set = h.store.set;
  h.store.set = async (key, value, ttl) => {
    if (value.status === 'COMPLETE') throw new Error('completion write unavailable');
    return set(key, value, ttl);
  };
  await h.runner.trigger(); await h.runner.waitForIdle(); h.advance(3600000);
  const result = await h.runner.trigger();
  assert.equal(result.status, 'DELIVERY_UNCONFIRMED'); assert.equal(result.reportId, 'report-1'); assert.equal(calls, 1);
});

test('an interrupted process remains locked until expiry and can then resume', async () => {
  let calls = 0;
  const h = fixture(async () => { calls++; return success; });
  assert.equal((await h.runner.status()).status, 'NOT_STARTED');
  await h.store.set('daily-trigger:2026-11-16', { status: 'RUNNING', date: '2026-11-16', owner: 'old-process', attempts: 1 }, 86400000);
  await h.store.claim('trigger:execution', 'old-process', 30 * 60000);
  assert.equal((await h.runner.trigger()).status, 'RUNNING'); assert.equal(calls, 0);
  h.advance(30 * 60000 + 1);
  assert.equal((await h.runner.status()).status, 'INTERRUPTED');
  assert.equal((await h.runner.trigger()).attempts, 2);
  await h.runner.waitForIdle(); assert.equal(calls, 1);
});
