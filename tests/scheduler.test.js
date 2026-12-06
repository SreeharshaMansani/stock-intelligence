'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createMemoryStateStore } = require('../src/runtimeState');
const { createTriggerRunner } = require('../src/triggerRunner');
const { createTriggerServer } = require('../dashboard-server');
const { dispatch } = require('./fixtures/dispatch');

const day = '2026-11-20';
const baseTime = Date.parse(day + 'T01:30:00Z');
const ok = userId => ({
  stored: true, status: 'APPROVED', reportId: 'report-' + userId,
  delivery: { status: 'SENT', messageId: 'message-' + userId },
});
const failure = (code, retryAt) => Object.assign(new Error(code), { code, retryAt });
const counts = ({ completed, failed, skipped, remaining }) => ({ completed, failed, skipped, remaining });

test('a single unsplittable prompt does not consume all batch retries', async () => {
  const now = () => baseTime;
  const store = createMemoryStateStore({ now });
  const runner = createTriggerRunner({ store, now, listUsers: async () => ['large', 'small'],
    execute: async id => {
      if (id === 'large') throw Object.assign(failure('AI_PENDING'), { reason: 'INPUT_LIMIT' });
      return ok(id);
    } });
  await runner.trigger();
  await runner.waitForIdle();
  const result = await runner.trigger();
  assert.equal(result.status, 'COMPLETE_WITH_ERRORS');
  assert.equal(result.attempts, 1);
  assert.equal(result.completed, 1);
  assert.equal(result.failed, 1);
});

test('typed batch membership is rebuilt instead of reusing an untyped v1 snapshot', async () => {
  const now = () => baseTime;
  const store = createMemoryStateStore({ now });
  const hex = '0123456789abcdef01234567';
  await store.set('daily-users:v1:' + day, {
    status: 'COMPLETE', date: day, attempts: 1, users: [{ userId: hex, status: 'COMPLETE' }],
  }, 3 * 86400000);
  const processed = [];
  const runner = createTriggerRunner({
    store, now, listUsers: async () => [hex, 'string:' + hex],
    async execute(userId) { processed.push(userId); return ok(userId); },
  });
  assert.equal((await runner.trigger()).status, 'ACCEPTED');
  await runner.waitForIdle();
  assert.deepEqual(processed, [hex, 'string:' + hex]);
  assert.equal((await runner.status()).completed, 2);
});

test('batch proceeds past failed or skipped users and only retries due work after restart', async () => {
  let time = baseTime;
  const now = () => time;
  const store = createMemoryStateStore({ now });
  const calls = [];
  const retryAt = time + 15 * 60_000;
  const runner = createTriggerRunner({
    store, now,
    listUsers: async () => ['alice', 'bob', 'carol', 'dan', 'eve'],
    async execute(userId, options) {
      calls.push(userId);
      assert.equal(options.reportDate, day);
      if (userId === 'alice') throw failure('DATA_PENDING', retryAt);
      if (userId === 'bob') throw failure('DELIVERY_UNCONFIRMED');
      if (userId === 'carol') return { skipped: 'INACTIVE_OR_EMPTY' };
      return ok(userId);
    },
  });
  assert.equal((await runner.trigger()).status, 'ACCEPTED');
  await runner.waitForIdle();
  assert.deepEqual(calls, ['alice', 'bob', 'carol', 'dan', 'eve']);
  assert.deepEqual(counts(await runner.status()), { completed: 2, failed: 1, skipped: 1, remaining: 1 });
  const resumed = createTriggerRunner({
    store, now,
    listUsers: assert.fail,
    async execute(userId) { calls.push(userId); return ok(userId); },
  });
  assert.equal((await resumed.trigger()).retryAt, retryAt);
  assert.equal((await resumed.status()).attempts, 1);
  time = retryAt;
  assert.equal((await resumed.trigger()).status, 'ACCEPTED');
  await resumed.waitForIdle();
  assert.deepEqual(calls, ['alice', 'bob', 'carol', 'dan', 'eve', 'alice']);
  const final = await resumed.trigger();
  assert.equal(final.status, 'COMPLETE_WITH_ERRORS');
  assert.deepEqual(counts(final), { completed: 3, failed: 1, skipped: 1, remaining: 0 });
  assert.equal(final.attempts, 2);
});

test('overlapping trigger requests share one execution and shutdown leaves later users pending', async () => {
  const now = () => baseTime;
  const store = createMemoryStateStore({ now });
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  const runner = createTriggerRunner({
    store, now, signal: controller.signal,
    listUsers: async () => ['alice', 'bob'],
    async execute(userId, options) {
      calls.push(userId);
      assert.equal(options.signal, controller.signal);
      started.resolve();
      await release.promise;
      return ok(userId);
    },
  });
  assert.equal((await runner.trigger()).status, 'ACCEPTED');
  await started.promise;
  try {
    assert.equal((await runner.trigger()).status, 'RUNNING');
    controller.abort();
  } finally { release.resolve(); }
  await runner.waitForIdle();
  assert.deepEqual(calls, ['alice']);
  assert.deepEqual(counts(await runner.status()), { completed: 1, failed: 0, skipped: 0, remaining: 1 });
  assert.equal((await runner.trigger()).status, 'BUSY');
  const recovered = createTriggerRunner({
    store, now, listUsers: assert.fail,
    async execute(userId) { calls.push(userId); return ok(userId); },
  });
  await recovered.trigger();
  await recovered.waitForIdle();
  assert.deepEqual(calls, ['alice', 'bob']);
  assert.equal((await recovered.status()).status, 'COMPLETE');
});

test('a failed batch start releases both leases and leaves work for the next trigger', async () => {
  const now = () => baseTime;
  const memory = createMemoryStateStore({ now });
  let failStart = true;
  const store = { ...memory, async set(key, job, ttl) {
    if (failStart && job.status === 'RUNNING') throw failure('STATE_UNAVAILABLE');
    return memory.set(key, job, ttl);
  } };
  const calls = [];
  const runner = createTriggerRunner({
    store, now, listUsers: async () => ['alice'],
    async execute(userId) { calls.push(userId); return ok(userId); },
  });
  await assert.rejects(runner.trigger(), { code: 'STATE_UNAVAILABLE' });
  assert.deepEqual(calls, []);
  failStart = false;
  assert.equal((await runner.trigger()).status, 'ACCEPTED');
  await runner.waitForIdle();
  assert.deepEqual(calls, ['alice']);
  assert.equal((await runner.status()).attempts, 1);
});

test('a long-running CLI pipeline does not consume scheduled executions', async () => {
  let time = baseTime;
  const now = () => time;
  const store = createMemoryStateStore({ now });
  const calls = [];
  await store.claim('pipeline:lease', 'cli', 30 * 60_000);
  const runner = createTriggerRunner({
    store, now, maxRunsPerDay: 1, listUsers: async () => ['alice', 'bob'],
    async execute(userId) { calls.push(userId); return ok(userId); },
  });
  for (let attempt = 0; attempt < 5; attempt++) {
    assert.equal((await runner.trigger()).status, 'BUSY');
    time += 60_000;
  }
  assert.equal((await runner.status()).attempts, 0);
  assert.deepEqual(calls, []);
  await store.release('pipeline:lease', 'cli');
  assert.equal((await runner.trigger()).status, 'ACCEPTED');
  await runner.waitForIdle();
  assert.deepEqual(calls, ['alice', 'bob']);
  assert.equal((await runner.status()).status, 'COMPLETE');
  assert.equal((await runner.status()).attempts, 1);
});

test('pipeline contention after admission refunds only an execution with no pipeline work', async () => {
  for (const firstUserCompletes of [false, true]) {
    let time = baseTime;
    let blocked = true;
    const now = () => time;
    const store = createMemoryStateStore({ now });
    const calls = [];
    const runner = createTriggerRunner({
      store, now, maxRunsPerDay: 2, listUsers: async () => ['alice', 'bob', 'carol'],
      async execute(userId) {
        calls.push(userId);
        if (blocked && !(firstUserCompletes && userId === 'alice')) throw failure('RUN_BUSY');
        return ok(userId);
      },
    });
    await runner.trigger();
    await runner.waitForIdle();
    const paused = await runner.status();
    assert.equal(paused.status, 'PENDING');
    assert.equal(paused.attempts, firstUserCompletes ? 1 : 0);
    assert.deepEqual(calls, firstUserCompletes ? ['alice', 'bob'] : ['alice']);
    blocked = false;
    time += 60_000;
    await runner.trigger();
    await runner.waitForIdle();
    const complete = await runner.status();
    assert.equal(complete.status, 'COMPLETE');
    assert.equal(complete.completed, 3);
    assert.equal(complete.attempts, firstUserCompletes ? 2 : 1);
    assert.equal(calls.filter(userId => userId === 'carol').length, 1);
  }
});

test('the daily admission cap preserves unfinished counts and resets on the next date', async () => {
  let time = baseTime;
  const now = () => time;
  const store = createMemoryStateStore({ now });
  const calls = [];
  const runner = createTriggerRunner({
    store, now, maxRunsPerDay: 1, listUsers: async () => ['owner'],
    async execute(userId, options) {
      calls.push(options.reportDate);
      if (options.reportDate === day) throw failure('AI_PENDING');
      return ok(userId);
    },
  });
  await runner.trigger();
  await runner.waitForIdle();
  assert.equal((await runner.status()).status, 'ATTEMPT_LIMIT');
  time += 60 * 60_000;
  assert.equal((await runner.trigger()).remaining, 1);
  time = baseTime + 24 * 60 * 60_000;
  await runner.trigger();
  await runner.waitForIdle();
  assert.deepEqual(calls, [day, '2026-11-21']);
  assert.equal((await runner.status()).status, 'COMPLETE');
});

test('cron endpoints reject unauthorized and invalid requests before touching the runner', async () => {
  const secret = 'test-secret-only-01234567890123456789';
  const calls = [];
  const server = createTriggerServer({ secret, getRunner: async () => ({
    async status(date) { calls.push(['status', date]); return { status: 'COMPLETE', date }; },
    async trigger(date) { calls.push(['trigger', date]); return { status: 'ACCEPTED', date }; },
  }) });
  const post = { url: '/api/cron-trigger', method: 'POST' };
  const headers = { authorization: 'Bearer ' + secret };
  assert.equal((await dispatch(server, post)).status, 401);
  assert.equal((await dispatch(server, { ...post, headers, url: post.url + '?date=2026-02-30' })).status, 400);
  assert.deepEqual(calls, []);
  assert.equal((await dispatch(server, { ...post, headers, url: post.url + '?date=' + day })).status, 202);
  assert.equal((await dispatch(server, { headers, url: '/api/cron-status?date=' + day })).status, 200);
  assert.deepEqual(calls, [['trigger', day], ['status', day]]);
});

test('Worker retries a cold-start page and posts again only to resume due work', async () => {
  const { runScheduled } = await import('../cloudflare-worker/worker.js');
  let time = baseTime;
  const requests = [];
  const retryAt = time + 100_000;
  const replies = [
    () => new Response('<html>Starting</html>', { status: 200 }),
    () => Response.json({ status: 'OK', service: 'stock-intelligence' }),
    () => Response.json({ status: 'ACCEPTED', date: day }, { status: 202 }),
    () => Response.json({ status: 'PENDING', date: day, retryAt }),
    () => Response.json({ status: 'PENDING', date: day, retryAt }),
    () => Response.json({ status: 'COMPLETE', date: day, completed: 2 }),
  ];
  const state = await runScheduled({
    TRIGGER_URL: 'https://origin.example.test/api/cron-trigger',
    CRON_SECRET: 'test-secret-only-01234567890123456789',
  }, {
    now: () => time,
    sleep: async ms => { time += ms; },
    async fetchImpl(url, options) {
      assert.equal(Object.hasOwn(options.headers, 'Authorization'), new URL(url).pathname !== '/healthz');
      requests.push([new URL(url).pathname, new URL(url).searchParams.get('date'), options.method, time]);
      const next = replies.shift();
      assert.ok(next, 'unexpected retry');
      return next();
    },
  });
  assert.equal(state.status, 'COMPLETE');
  assert.equal(state.completed, 2);
  assert.deepEqual(requests.map(([path, date, method]) => [path, date, method]), [
    ['/healthz', null, 'GET'],
    ['/healthz', null, 'GET'],
    ['/api/cron-trigger', null, 'POST'],
    ['/api/cron-status', day, 'GET'],
    ['/api/cron-status', day, 'GET'],
    ['/api/cron-trigger', day, 'POST'],
  ]);
  assert.ok(requests.at(-1)[3] >= retryAt);
});

test('the scheduler completes a stored report without claiming it was emailed', async () => {
  const store = createMemoryStateStore();
  const runner = createTriggerRunner({ store, listUsers: async () => ['alice'],
    execute: async () => ({ stored: true, storageOnly: true, delivery: { status: 'DISABLED' } }) });
  await runner.trigger();
  await runner.waitForIdle();
  assert.equal((await runner.status()).status, 'COMPLETE');
});
