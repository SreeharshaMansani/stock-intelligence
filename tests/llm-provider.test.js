'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { generateReport, llmIdentity } = require('../src/llm');
const env = { LLM_API_KEY: 'writer-secret', LLM_BASE_URL: 'https://example.com/v1', LLM_MODEL: 'configured-model' };
const response = { data: { choices: [{ message: { content: '{"approved":true,"issues":[]}' }, finish_reason: 'stop' }] } };

test('keeps the configured model and uses a separate reviewer model when explicitly set', async () => {
  const calls = [];
  const http = { post: async (url, body, options) => { calls.push({ url, body, options }); return response; } };
  const settings = { ...env, REVIEW_LLM_MODEL: 'review-model' };
  await generateReport('evidence', { env: settings, http });
  await generateReport('review evidence', { env: settings, http, role: 'review' });
  assert.equal(calls[0].body.model, 'configured-model');
  assert.equal(calls[1].body.model, 'review-model');
  assert.equal(calls[1].options.headers.Authorization, 'Bearer writer-secret');
  assert.ok(!JSON.stringify(llmIdentity(settings)).includes('writer-secret'));
});

test('a different reviewer host requires its own key; credentials cannot be embedded in the URL', async () => {
  const http = { post: () => assert.fail('no credential transmission') };
  await assert.rejects(generateReport('review', { env: { ...env, REVIEW_LLM_BASE_URL: 'https://other.example/v1' }, http, role: 'review' }));
  for (const base of ['http://example.com', 'https://user:secret@example.com', 'https://example.com?key=secret']) {
    await assert.rejects(generateReport('evidence', { env: { ...env, LLM_BASE_URL: base }, http }));
  }
});

test('input limits prevent oversized calls and provider failures do not expose authenticated requests', async () => {
  await assert.rejects(generateReport('too long', { env: { ...env, LLM_MAX_INPUT_CHARS: '3' },
    http: { post: () => assert.fail('oversized') } }), error => error.code === 'INPUT_LIMIT');
  await assert.rejects(generateReport('evidence', { env, http: { post: async () => {
    throw { message: 'writer-secret', config: { headers: { Authorization: 'writer-secret' } },
      response: { status: 429, headers: { 'retry-after': '60' } } };
  } } }), error => {
    assert.equal(error.code, 'PROVIDER_RATE_LIMIT'); assert.equal(error.retryAfterMs, 60000);
    assert.ok(!JSON.stringify(error).includes('writer-secret')); assert.ok(!error.message.includes('writer-secret')); return true;
  });
});

test('truncated or empty provider output is never returned as a complete explanation', async () => {
  for (const choice of [{ finish_reason: 'length', message: { content: '{}' } }, { message: { content: '' } }]) {
    await assert.rejects(generateReport('evidence', { env, http: { post: async () => ({ data: { choices: [choice] } }) } }));
  }
});

test('transport-only tuning preserves approved-analysis identity while model changes invalidate it', () => {
  assert.deepEqual(llmIdentity(env), llmIdentity({ ...env, LLM_TIMEOUT_MS: '60000', LLM_MAX_INPUT_CHARS: '200000' }));
  assert.notDeepEqual(llmIdentity(env), llmIdentity({ ...env, LLM_MODEL: 'different-model' }));
});
