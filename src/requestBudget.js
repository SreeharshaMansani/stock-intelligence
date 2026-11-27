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
  deadline = Infinity, signal, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  random = Math.random, cooldown } = {}) {
  positiveInteger(limit, null);
  if (limit == null) throw new Error('Request limit is required');
  // Preserve cooldowns across runs without storing provider credentials.
  const cooldownKey = cooldown && `provider-cooldown:${stableHash(cooldown.identity)}`;
  const roleCooldownKeys = Object.fromEntries(Object.entries(cooldown?.identities || {})
    .map(([role, identity]) => [role, `provider-cooldown:${stableHash(identity)}`]));
  // Read the old shared key as well until any pre-deployment cooldown expires.
  const cooldownKeys = [...new Set([cooldownKey, ...Object.values(roleCooldownKeys)].filter(Boolean))];
  const checkTime = () => {
    if (signal?.aborted || now() >= deadline) {
      throw Object.assign(new Error('Request window ended; resume on a later run'), { code: 'REQUEST_DEFERRED' });
    }
  };
  let used = 0, nextLocalStart = 0, consecutiveFailures = 0, blocked = null, retryAt = null;
  return {
    get used() { return used; },
    get retryAt() { return retryAt > now() ? retryAt : null; },
    async run(operation, { beforeAttempt = async () => {}, maxAttempts = 2, role } = {}) {
      const requestCooldownKey = roleCooldownKeys[role] || cooldownKey;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        checkTime();
        if (blocked) throw blocked;
        if (used >= limit) {
          throw Object.assign(new Error('Request budget exhausted; resume on a later run'), { code: 'REQUEST_BUDGET_EXHAUSTED' });
        }
        const saved = cooldown ? (await Promise.all(cooldownKeys.map(key => cooldown.store.get(key)))).filter(Boolean) : [];
        const cooling = saved.reduce((latest, entry) => entry.retryAt > (latest?.retryAt || 0) ? entry : latest, null);
        const remaining = cooling?.retryAt - now();
        if (remaining > 0) {
          retryAt = cooling.retryAt;
          throw Object.assign(new Error('Provider cooldown is active; retry later'), {
            code: 'PROVIDER_COOLDOWN', status: cooling.status, retryAt,
            retryAfterMs: remaining, safeProviderError: true, transient: false,
          });
        }
        const nextStart = Math.max(nextLocalStart, ...saved.map(entry => entry.nextStart || 0));
        const wait = Math.max(0, nextStart - now());
        if (wait > maxWaitMs || now() + wait >= deadline) {
          throw Object.assign(new Error('Provider pacing exceeds this run budget'), { code: 'REQUEST_DEFERRED' });
        }
        if (wait) await sleep(wait);
        checkTime();
        // Separate user budgets still enforce the same provider's pacing between reports.
        if (cooldown && minIntervalMs > 0) {
          await cooldown.store.set(requestCooldownKey, { nextStart: now() + minIntervalMs }, minIntervalMs);
          checkTime();
        }
        await beforeAttempt();
        used++;
        nextLocalStart = now() + minIntervalMs;
        try {
          const result = await operation();
          consecutiveFailures = 0;
          return result;
        } catch (raw) {
          const error = providerError(raw, now());
          if (signal?.aborted && error.status === null) checkTime();
          consecutiveFailures++;
          const rateLimited = error.status === 429;
          const pauseOnFailure = rateLimited || error.status === 401 || error.status === 403;
          const delay = error.retryAfterMs ?? Math.round(1000 + random() * 500);
          const canRetry = attempt + 1 < maxAttempts && used < limit && consecutiveFailures < 2 &&
            (error.transient || (rateLimited && error.retryAfterMs !== null)) &&
            delay <= maxWaitMs && now() + delay < deadline;
          const pause = rateLimited ? (error.retryAfterMs ?? 60000) : 60000;
          if (cooldown && pause > 0 && (pauseOnFailure || (error.transient && !canRetry))) {
            const failedAt = now();
            retryAt = failedAt + pause;
            await cooldown.store.set(requestCooldownKey, {
              retryAt, nextStart: nextLocalStart, status: error.status || null, reason: error.code,
            }, Math.max(pause, nextLocalStart - failedAt));
            error.retryAt = retryAt;
          }
          if (!canRetry) {
            if (pauseOnFailure || (error.transient && consecutiveFailures >= 2)) blocked = error;
            throw error;
          }
          if (delay) await sleep(delay);
        }
      }
    },
  };
}

module.exports = { createRequestBudget, providerError, positiveInteger };
