'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { createTriggerServer } = require('../dashboard-server');
const secret = 'test-secret-'.repeat(4);

async function setup(t, runner) {
  let initialized = 0;
  const server = createTriggerServer({ secret, getRunner: async () => { initialized++; return runner; } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const request = (path, { method = 'GET', authorized = false } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path, method,
      headers: authorized ? { Authorization: `Bearer ${secret}` } : {} }, res => {
      let body = ''; res.setEncoding('utf8'); res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: body ? JSON.parse(body) : null }));
    });
    req.on('error', reject); req.end();
  });
  return { request, initialized: () => initialized };
}

test('health and unauthorized triggers do not initialize storage or run the pipeline', async t => {
  assert.throws(() => createTriggerServer({ secret: 'short' }), /CRON_SECRET/);
  const h = await setup(t, { trigger: () => assert.fail('not authorized') });
  for (const route of ['/', '/wake', '/healthz']) assert.equal((await h.request(route)).status, 200);
  assert.equal((await h.request('/api/cron-trigger')).status, 401);
  assert.equal((await h.request('/api/cron-status')).status, 401);
  assert.equal((await h.request('/missing')).status, 404);
  assert.equal(h.initialized(), 0);
});

test('authorized trigger supports POST and legacy GET while status only reads state', async t => {
  let triggers = 0, reads = 0;
  const h = await setup(t, {
    trigger: async () => { triggers++; return { status: 'ACCEPTED', date: '2026-11-16' }; },
    status: async date => { reads++; assert.equal(date, '2026-11-16'); return { status: 'RUNNING', date }; },
  });
  for (const method of ['GET', 'POST']) {
    const response = await h.request('/api/cron-trigger', { method, authorized: true });
    assert.equal(response.status, 202); assert.equal(response.body.status, 'ACCEPTED');
    assert.equal(response.headers['cache-control'], 'no-store');
  }
  assert.equal((await h.request('/api/cron-status?date=2026-11-16', { authorized: true })).body.status, 'RUNNING');
  assert.equal(triggers, 2); assert.equal(reads, 1);
});

test('force bypasses, unsupported methods and invalid dates never enter the runner', async t => {
  const h = await setup(t, {});
  assert.equal((await h.request('/api/cron-trigger?force=true', { authorized: true })).status, 400);
  assert.equal((await h.request('/api/cron-trigger', { method: 'DELETE', authorized: true })).status, 405);
  assert.equal((await h.request('/api/cron-status', { method: 'POST', authorized: true })).status, 405);
  for (const date of ['bad', '2026-02-30', '2026-99-99']) {
    assert.equal((await h.request(`/api/cron-status?date=${date}`, { authorized: true })).status, 400);
  }
  assert.equal(h.initialized(), 0);
});

test('busy requests return Retry-After and failures expose no private details', async t => {
  let fail = false;
  const h = await setup(t, { trigger: async () => {
    if (fail) throw new Error('private-connection-string');
    return { status: 'BUSY', date: '2026-11-16', retryAfter: 5 };
  } });
  const busy = await h.request('/api/cron-trigger', { authorized: true });
  assert.equal(busy.status, 503); assert.equal(busy.headers['retry-after'], '5');
  fail = true;
  const error = await h.request('/api/cron-trigger', { authorized: true });
  assert.equal(error.status, 503); assert.deepEqual(error.body, { error: 'TRIGGER_UNAVAILABLE' });
});
