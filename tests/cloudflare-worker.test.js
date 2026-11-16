'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const worker = import(pathToFileURL(path.resolve(__dirname, '../cloudflare-worker/worker.js')).href);
const env = { TRIGGER_URL: 'https://example.com/api/cron-trigger', CRON_SECRET: 'fake-secret-'.repeat(4) };
const response = status => Response.json({ status, date: '2026-11-16' });
function clock() {
  let time = 0;
  const sleeps = [];
  return { now: () => time, sleep: async ms => { sleeps.push(ms); time += ms; }, sleeps };
}

test('Worker triggers once then polls status without starting another report', async () => {
  const { runScheduled } = await worker, calls = [], states = ['ACCEPTED', 'RUNNING', 'COMPLETE'];
  const result = await runScheduled(env, { ...clock(), fetchImpl: async (url, options) => {
    calls.push({ url, method: options.method });
    assert.equal(options.headers.Authorization, `Bearer ${env.CRON_SECRET}`);
    assert.equal(options.redirect, 'error'); assert.ok(options.signal);
    assert.ok(!url.includes(env.CRON_SECRET));
    return response(states.shift());
  } });
  assert.equal(result.status, 'COMPLETE');
  assert.deepEqual(calls, [
    { url: env.TRIGGER_URL, method: 'POST' },
    { url: 'https://example.com/api/cron-status?date=2026-11-16', method: 'GET' },
    { url: 'https://example.com/api/cron-status?date=2026-11-16', method: 'GET' },
  ]);
});

test('completed or deferred days stop after one trigger request', async () => {
  const { runScheduled } = await worker;
  for (const status of ['COMPLETE', 'DEFERRED', 'AI_PENDING', 'REJECTED', 'DELIVERY_UNCONFIRMED', 'ATTEMPT_LIMIT']) {
    let calls = 0;
    const result = await runScheduled(env, { ...clock(), fetchImpl: async () => { calls++; return response(status); } });
    assert.equal(result.status, status); assert.equal(calls, 1);
  }
});

test('cold-start HTML and temporary failures are retried within a fixed bound', async () => {
  const { runScheduled } = await worker;
  const time = clock(); let calls = 0;
  const result = await runScheduled(env, { ...time, fetchImpl: async () => {
    calls++;
    if (calls === 1) return new Response('<html>Waking up</html>', { status: 200 });
    if (calls === 2) return new Response('Busy', { status: 503, headers: { 'Retry-After': '5' } });
    return response('COMPLETE');
  } });
  assert.equal(result.status, 'COMPLETE'); assert.equal(calls, 3); assert.deepEqual(time.sleeps, [10000, 5000]);
  calls = 0;
  await assert.rejects(runScheduled(env, { ...clock(), fetchImpl: async () => { calls++; throw new Error('private upstream failure'); } }), /did not confirm/);
  assert.equal(calls, 3);
});

test('invalid configuration and rejected authentication do not keep retrying', async () => {
  const { runScheduled } = await worker;
  for (const invalid of [{ ...env, CRON_SECRET: '' }, { ...env, TRIGGER_URL: 'http://example.com/api/cron-trigger' },
    { ...env, TRIGGER_URL: `${env.TRIGGER_URL}?force=true` }, { ...env, TRIGGER_URL: 'https://user:pass@example.com/api/cron-trigger' }]) {
    await assert.rejects(runScheduled(invalid, { fetchImpl: () => assert.fail('invalid configuration must not call server') }));
  }
  let calls = 0;
  await assert.rejects(runScheduled(env, { ...clock(), fetchImpl: async () => { calls++; return new Response('private body', { status: 401 }); } }), /HTTP 401/);
  assert.equal(calls, 1);
});

test('Worker polling and long Retry-After values cannot exceed its time budget', async () => {
  const { runScheduled } = await worker, time = clock(); let calls = 0;
  const state = await runScheduled(env, { ...time, maxDurationMs: 110000,
    fetchImpl: async () => { calls++; return response('RUNNING'); } });
  assert.equal(state.status, 'RUNNING'); assert.equal(calls, 4); assert.equal(time.now(), 90000);
  calls = 0;
  await assert.rejects(runScheduled(env, { ...clock(), fetchImpl: async () => {
    calls++; return new Response('Rate limited', { status: 429, headers: { 'Retry-After': '120' } });
  } }), /did not confirm/);
  assert.equal(calls, 1);
});

test('Worker retains the original weekday IST schedule and visits do not trigger work', async () => {
  const config = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../cloudflare-worker/wrangler.jsonc'), 'utf8'));
  assert.deepEqual(config.triggers.crons, ['30 1 * * MON-FRI', '40 1 * * MON-FRI', '50 1 * * MON-FRI']);
  assert.equal(config.main, 'worker.js'); assert.equal(config.vars.CRON_SECRET, undefined);
  const handler = (await worker).default;
  assert.equal((await handler.fetch()).status, 200);
});
