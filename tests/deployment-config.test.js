'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkConfiguration } = require('../scripts/check-config');

const configured = {
  MONGODB_URI: 'mongodb://localhost:27017/test', INDIAN_API_KEY: 'test-market-key',
  LLM_API_KEY: 'test-llm-key', LLM_BASE_URL: 'https://example.test/v1', LLM_MODEL: 'test-model',
  GOOGLE_CLIENT_ID: 'test.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'secret',
  GOOGLE_REDIRECT_URI: 'https://example.test/api/watchlist/google/callback',
  CRON_SECRET: 'test-secret-only-01234567890123456789',
};

test('deployment configuration validates offline without requiring an owner for the web service', () => {
  assert.deepEqual(checkConfiguration(configured), []);
  assert.deepEqual(checkConfiguration({ ...configured, INDIAN_API_MIN_INTERVAL_MS: '0', LLM_MIN_INTERVAL_MS: '0' }), []);
  assert.deepEqual(checkConfiguration({ ...configured, INDIAN_API_BASE_URL: 'https://stock.indianapi.in/' }), []);
  assert.ok(checkConfiguration({ ...configured, INDIAN_API_BASE_URL: 'https://typo.example.test' })
    .some(error => error.includes('INDIAN_API_BASE_URL')));
});

test('deployment check rejects incomplete settings and invalid transport configuration without exposing secrets', () => {
  const errors = checkConfiguration({ ...configured,
    MONGODB_URI: 'not-a-uri-secret', LLM_BASE_URL: 'http://user:secret@example.test',
    GOOGLE_REDIRECT_URI: 'invalid-sender-secret', CRON_SECRET: 'too-short-secret',
    TIMEZONE: 'invalid-zone-secret', CRON_MAX_RUNS_PER_DAY: '11',
  });
  assert.equal(errors.length, 6);
  for (const value of ['not-a-uri-secret', 'user:secret', 'invalid-sender-secret', 'too-short-secret', 'invalid-zone-secret']) {
    assert.ok(errors.every(error => !error.includes(value)));
  }
  assert.ok(checkConfiguration({ NODE_ENV: 'production' }).length >= 5);
  assert.ok(checkConfiguration({ ...configured, REVIEW_LLM_BASE_URL: 'https://reviewer.example.test/v1' })
    .some(error => error.includes('REVIEW_LLM')));
});

test('local dashboard needs no cron secret and production still requires it', async () => {
  const { createTriggerServer, startServer } = require('../dashboard-server');
  const { createWatchlistHandler } = require('../src/watchlistHttp');
  const { dispatch } = require('./fixtures/dispatch');
  const server = createTriggerServer({ secret: '', getRunner: assert.fail, watchlist: createWatchlistHandler({ env: {} }) });
  for (const url of ['/healthz', '/watchlist', '/watchlist/app.js', '/watchlist/style.css']) {
    assert.equal((await dispatch(server, { url })).status, 200, url);
  }
  for (const url of ['/api/cron-trigger', '/api/cron-status']) assert.equal((await dispatch(server, { url })).status, 404);
  assert.deepEqual(checkConfiguration({ ...configured, CRON_SECRET: '' }), []);
  assert.ok(checkConfiguration({ ...configured, CRON_SECRET: '', NODE_ENV: 'production' }).some(e => e.includes('CRON_SECRET')));
  assert.throws(() => startServer({ env: { NODE_ENV: 'production' } }), /CRON_SECRET/);
});
