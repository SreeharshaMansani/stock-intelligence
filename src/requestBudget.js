'use strict';
const { stableHash } = require('./runtimeState');

function positiveInteger(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined || value === '') return fallback;
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result <= 0 || result > max) throw new Error('Invalid positive integer configuration');
  return result;
}

function providerError(error, now = Date.now()) {
  if (error?.safeProviderError) return error;
  const status = Number(error?.response?.status) || null;
  const header = error?.response?.headers?.['retry-after'];
  const delay = header == null ? null : /^\d+(?:\.\d+)?$/.test(String(header))
    ? Number(header) * 1000 : Date.parse(header) - now;
  const retryAfterMs = Number.isFinite(delay) ? Math.max(0, delay) : null;
  const transient = [408, 500, 502, 503, 504].includes(status) ||
    ['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'ENOTFOUND'].includes(error?.code);
  const code = status === 429 ? 'PROVIDER_RATE_LIMIT' : [401, 403].includes(status)
    ? 'PROVIDER_AUTH_ERROR' : transient ? 'PROVIDER_UNAVAILABLE' : 'PROVIDER_ERROR';
  // Do not retain Axios errors, messages, bodies or headers: these can contain credentials.
  return Object.assign(new Error(`Provider request failed${status ? ` (HTTP ${status})` : ''}`), {
    code, status, retryAfterMs, transient, safeProviderError: true,
  });
}

function createRequestBudget({ limit, minIntervalMs = 0, maxWaitMs = 15000,
  deadline = Infinity, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  random = Math.random, cooldown } = {}) {
  positiveInteger(limit, null);
  if (limit == null) throw new Error('Request limit is required');
  // Preserve cooldowns across runs without storing provider credentials.
  const cooldownKey = cooldown && `provider-cooldown:${stableHash(cooldown.identity)}`;
  let used = 0, lastStarted = null, consecutiveFailures = 0, blocked = null;
  return {
    get used() { return used; },
    async run(operation, { beforeAttempt = async () => {} } = {}) {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (blocked) throw blocked;
        if (used >= limit || now() >= deadline) {
          throw Object.assign(new Error('Request budget exhausted; resume on a later run'), { code: 'REQUEST_BUDGET_EXHAUSTED' });
        }
        const saved = cooldown && await cooldown.store.get(cooldownKey);
        const remaining = saved?.retryAt - now();
        if (remaining > 0) throw Object.assign(new Error('Provider cooldown is active; retry later'), {
          code: 'PROVIDER_COOLDOWN', status: saved.status, retryAt: saved.retryAt,
          retryAfterMs: remaining, safeProviderError: true, transient: false,
        });
        const wait = lastStarted === null ? 0 : Math.max(0, minIntervalMs - (now() - lastStarted));
        if (wait > maxWaitMs || now() + wait >= deadline) {
          throw Object.assign(new Error('Provider pacing exceeds this run budget'), { code: 'REQUEST_DEFERRED' });
        }
        if (wait) await sleep(wait);
        if (now() >= deadline) throw Object.assign(new Error('Run deadline reached'), { code: 'REQUEST_DEFERRED' });
        await beforeAttempt();
        used++;
        lastStarted = now();
        try {
          const result = await operation();
          consecutiveFailures = 0;
          return result;
        } catch (raw) {
          const error = providerError(raw, now());
          consecutiveFailures++;
          const delay = error.retryAfterMs ?? Math.round(1000 + random() * 500);
          const canRetry = attempt === 0 && used < limit && consecutiveFailures < 2 &&
            (error.transient || (error.status === 429 && error.retryAfterMs !== null)) &&
            delay <= maxWaitMs && now() + delay < deadline;
          if (cooldown && ([401, 403, 429].includes(error.status) || (error.transient && !canRetry))) {
            const pause = error.status === 429 ? (error.retryAfterMs ?? 60000) : 60000;
            if (pause > 0) await cooldown.store.set(cooldownKey, {
              retryAt: now() + pause, status: error.status || null, reason: error.code,
            }, pause);
          }
          if (!canRetry) {
            if ([401, 403, 429].includes(error.status) || (error.transient && consecutiveFailures >= 2)) blocked = error;
            throw error;
          }
          if (delay) await sleep(delay);
        }
      }
    },
  };
}

module.exports = { createRequestBudget, providerError, positiveInteger };
