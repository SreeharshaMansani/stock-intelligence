'use strict';
require('dotenv').config();
const http = require('node:http');
const { createHash, timingSafeEqual } = require('node:crypto');
const { createMongoStateStore } = require('./src/runtimeState');
const { createTriggerRunner } = require('./src/triggerRunner');
const { run } = require('./index');
const { positiveInteger } = require('./src/requestBudget');
const { closeClient } = require('./src/mongoClient');

function createTriggerServer({ secret = process.env.CRON_SECRET, getRunner } = {}) {
  if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{32,256}$/.test(secret)) throw new Error('CRON_SECRET must contain 32–256 URL-safe characters');
  const expected = createHash('sha256').update(`Bearer ${secret}`).digest();
  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  };
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (['/', '/wake', '/healthz'].includes(url.pathname) && ['GET', 'HEAD'].includes(req.method)) {
        return send(res, 200, { status: 'OK', service: 'stock-intelligence' });
      }
      if (!['/api/cron-trigger', '/api/cron-status'].includes(url.pathname)) return send(res, 404, { error: 'NOT_FOUND' });
      const authorization = req.headers.authorization;
      if (typeof authorization !== 'string' || !timingSafeEqual(expected, createHash('sha256').update(authorization).digest())) {
        return send(res, 401, { error: 'UNAUTHORIZED' });
      }
      if (url.pathname === '/api/cron-status') {
        if (req.method !== 'GET') return send(res, 405, { error: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET' });
        const date = url.searchParams.get('date');
        if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) ||
            new Date(date).toISOString().slice(0, 10) !== date)) return send(res, 400, { error: 'INVALID_DATE' });
        return send(res, 200, await (await getRunner()).status(date || undefined));
      }
      if (!['GET', 'POST'].includes(req.method)) return send(res, 405, { error: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET, POST' });
      if (url.search) return send(res, 400, { error: 'TRIGGER_QUERY_PARAMETERS_NOT_SUPPORTED' });
      const result = await (await getRunner()).trigger();
      const code = result.status === 'BUSY' ? 503 : ['ACCEPTED', 'RUNNING'].includes(result.status) ? 202 : 200;
      return send(res, code, result, result.retryAfter ? { 'Retry-After': String(result.retryAfter) } : {});
    } catch {
      return send(res, 503, { error: 'TRIGGER_UNAVAILABLE' }, { 'Retry-After': '30' });
    }
  });
}

function startServer({ env = process.env } = {}) {
  let runnerPromise;
  const getRunner = () => {
    if (!runnerPromise) runnerPromise = createMongoStateStore().then(store => createTriggerRunner({
      store, timezone: env.TIMEZONE || 'Asia/Kolkata', maxRunsPerDay: positiveInteger(env.CRON_MAX_RUNS_PER_DAY, 3, 10),
      execute: () => run({ env, closeDatabase: false, emailEnabled: true }),
    })).catch(error => { runnerPromise = null; throw error; });
    return runnerPromise;
  };
  const server = createTriggerServer({ secret: env.CRON_SECRET, getRunner });
  server.listen(positiveInteger(env.PORT, 3000, 65535), '0.0.0.0', () => console.log('[HTTP] Stock Intelligence trigger server ready'));
  const shutdown = () => {
    const timeout = setTimeout(() => process.exit(0), 25000);
    timeout.unref();
    server.close(async () => {
      try { if (runnerPromise) await (await runnerPromise).waitForIdle(); }
      finally { await closeClient(); clearTimeout(timeout); }
    });
  };
  process.once('SIGTERM', shutdown); process.once('SIGINT', shutdown);
  return server;
}
if (require.main === module) {
  try { startServer(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { createTriggerServer, startServer };
