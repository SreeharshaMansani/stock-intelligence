'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRequestBudget, providerError } = require('../src/requestBudget');

function budget(options = {}) {
  let time = 0;
  const waits = [];
  return { waits, value: createRequestBudget({ limit: 4, now: () => time, random: () => 0,
    sleep: async ms => { waits.push(ms); time += ms; }, ...options }) };
}

test('all attempts, including transient retries, consume the shared limit', async () => {
  const { value } = budget(); let calls = 0;
  const operation = async () => { calls++; if (calls % 2) throw { response: { status: 503 } }; return 'ok'; };
  assert.equal(await value.run(operation), 'ok');
  assert.equal(await value.run(operation), 'ok');
  await assert.rejects(value.run(operation), error => error.code === 'REQUEST_BUDGET_EXHAUSTED');
  assert.equal(calls, 4); assert.equal(value.used, 4);
});

test('authentication and unbounded quota errors open the circuit without more provider calls', async () => {
  for (const status of [401, 403, 429]) {
    const { value } = budget(); let calls = 0;
    const operation = async () => { calls++; throw { response: { status }, message: 'secret-key' }; };
    for (let i = 0; i < 3; i++) await assert.rejects(value.run(operation), error => {
      assert.ok(!JSON.stringify(error).includes('secret-key')); return error.status === status;
    });
    assert.equal(calls, 1);
  }
});

test('Retry-After is honored only within the bounded wait allowance', async () => {
  const { value, waits } = budget(); let calls = 0;
  await value.run(async () => { if (++calls === 1) throw { response: { status: 429, headers: { 'retry-after': '3' } } }; });
  assert.deepEqual(waits, [3000]); assert.equal(calls, 2);
  const long = budget(); calls = 0;
  await assert.rejects(long.value.run(async () => { calls++; throw { response: { status: 429, headers: { 'retry-after': '600' } } }; }));
  assert.equal(calls, 1); assert.deepEqual(long.waits, []);
  const date = providerError({ response: { status: 429, headers: { 'retry-after': 'Thu, 01 Jan 1970 00:00:10 GMT' } } }, 1000);
  assert.equal(date.retryAfterMs, 9000);
});

test('two consecutive transient failures stop calls for the rest of the run', async () => {
  const { value } = budget(); let calls = 0;
  const operation = async () => { calls++; throw { code: 'ETIMEDOUT' }; };
  await assert.rejects(value.run(operation));
  await assert.rejects(value.run(operation));
  assert.equal(calls, 2);
});

test('pacing and deadline checks run before the provider attempt', async () => {
  const { value, waits } = budget({ minIntervalMs: 2000, deadline: 3000 });
  await value.run(async () => {}); await value.run(async () => {});
  await assert.rejects(value.run(() => assert.fail('past deadline')), error => error.code === 'REQUEST_DEFERRED');
  assert.deepEqual(waits, [2000]);
  const fresh = budget();
  await assert.rejects(fresh.value.run(() => assert.fail('state not saved'), {
    beforeAttempt: async () => { throw new Error('checkpoint failed'); },
  }));
  assert.equal(fresh.value.used, 0);
});
