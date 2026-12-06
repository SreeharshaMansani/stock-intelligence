'use strict';
const { randomUUID } = require('node:crypto');
const RETENTION = 3 * 86400000;
const LEASE = 30 * 60000;
const RUN_WINDOW = 20 * 60000;
const TERMINAL = new Set(['COMPLETE', 'COMPLETE_WITH_ERRORS', 'ATTEMPT_LIMIT']);
const RETRYABLE = new Set(['AI_PENDING', 'DATA_PENDING', 'RUN_DEFERRED', 'RUN_BUSY',
  'STATE_UNAVAILABLE', 'WATCHLIST_READ_FAILED', 'REPORT_STORAGE_FAILED']);
const KNOWN_ERRORS = new Set([...RETRYABLE, 'EMAIL_CONFIG_ERROR', 'DELIVERY_UNCONFIRMED', 'INPUT_LIMIT']);

function createTriggerRunner({ store, listUsers, execute, signal, now = Date.now, timezone = 'Asia/Kolkata', maxRunsPerDay = 3,
  logError = () => console.error('[Trigger] Could not persist execution outcome; inspect durable state') }) {
  const tasks = new Set();
  const today = () => new Date(now()).toLocaleDateString('en-CA', { timeZone: timezone });
  // v1 membership lost the distinction between ObjectIds and legacy string IDs.
  const jobKey = date => 'daily-users:v2:' + date;
  const save = job => store.set(jobKey(job.date), job, RETENTION);

  function pauseBatch(job, retryAt) {
    const exhausted = job.attempts >= maxRunsPerDay;
    job.status = exhausted ? 'ATTEMPT_LIMIT' : 'PENDING';
    job.retryAt = exhausted ? null : retryAt;
    return save(job);
  }

  function publicJob(job) {
    const counts = { total: job.users?.length ?? null, completed: 0, failed: 0, skipped: 0, remaining: 0 };
    for (const user of job.users || []) {
      if (user.status === 'COMPLETE') counts.completed++;
      else if (user.status === 'FAILED') counts.failed++;
      else if (user.status === 'SKIPPED') counts.skipped++;
      else counts.remaining++;
    }
    return { status: job.status, date: job.date, attempts: job.attempts || 0, ...counts,
      error: job.error || null, retryAt: job.retryAt || null };
  }

  async function status(date = today()) {
    const job = await store.get(jobKey(date));
    if (!job) return publicJob({ status: 'NOT_STARTED', date });
    if (job.status === 'RUNNING' && (await store.get('trigger:execution'))?.owner !== job.owner) {
      return publicJob({ ...job, status: 'INTERRUPTED' });
    }
    return publicJob(job);
  }

  async function processUsers(job, deadline) {
    if (!job.users) {
      job.users = (await listUsers()).map(userId => ({ userId, status: 'PENDING' }));
      await save(job);
    }
    let attemptedWork = false;
    for (const user of job.users) {
      if (signal?.aborted || now() >= deadline) break;
      if (user.status !== 'PENDING' || user.retryAt > now()) continue;
      try {
        const result = await execute(user.userId, { reportDate: job.date, deadline, signal });
        if (!result.skipped || result.stored) attemptedWork = true;
        if (result.skipped) {
          Object.assign(user, { status: 'SKIPPED', error: result.skipped, retryAt: null });
        } else {
          const storageOnly = result.storageOnly && result.delivery?.status === 'DISABLED';
          if (!result.stored || (!storageOnly && result.delivery?.status !== 'SENT')) {
            throw Object.assign(new Error('Delivery incomplete'), { code: 'DELIVERY_UNCONFIRMED', reportId: result.reportId });
          }
          Object.assign(user, { status: 'COMPLETE', reportId: result.reportId, reportStatus: result.status,
            deliveryStatus: result.delivery.status, messageId: result.delivery.messageId, error: null, retryAt: null });
        }
      } catch (error) {
        const code = error.code === 'AI_PENDING' && error.reason === 'INPUT_LIMIT' ? 'INPUT_LIMIT'
          : KNOWN_ERRORS.has(error.code) ? error.code : 'RUN_FAILED';
        const retry = RETRYABLE.has(code);
        Object.assign(user, { status: retry ? 'PENDING' : 'FAILED', error: code,
          retryAt: retry ? error.retryAt || (code === 'RUN_DEFERRED' ? now() : now() + 60000) : null,
          ...(error.reportId ? { reportId: error.reportId } : {}) });
        if (code === 'RUN_BUSY') {
          // A CLI run may acquire the pipeline lease after trigger admission.
          // Waiting for that run must not exhaust today's execution allowance.
          if (!attemptedWork) job.attempts--;
          return pauseBatch(job, user.retryAt);
        }
        attemptedWork = true;
      }
      await save(job);
    }

    const pending = job.users.filter(user => user.status === 'PENDING');
    if (pending.length) return pauseBatch(job, Math.min(...pending.map(user => user.retryAt || now())));
    job.retryAt = null;
    job.status = job.users.some(user => user.status === 'FAILED') ? 'COMPLETE_WITH_ERRORS' : 'COMPLETE';
    await save(job);
  }

  async function trigger(date = today()) {
    if (signal?.aborted) return { status: 'BUSY', date, retryAfter: 30 };
    const owner = randomUUID();
    if (!await store.claim('trigger:admission', owner, 60000)) return { status: 'BUSY', date, retryAfter: 5 };
    try {
      const previous = await store.get(jobKey(date));
      if (previous && TERMINAL.has(previous.status)) return publicJob(previous);
      const active = await store.get('trigger:execution');
      if (active) return previous?.status === 'RUNNING' && previous.owner === active.owner
        ? publicJob(previous) : { status: 'BUSY', date, retryAfter: 30 };
      if (previous?.retryAt > now()) return publicJob(previous);
      if ((previous?.attempts || 0) >= maxRunsPerDay) {
        await pauseBatch(previous, null);
        return publicJob(previous);
      }
      if (date !== today() && !previous) return publicJob({ status: 'NOT_STARTED', date });
      if (signal?.aborted) return { status: 'BUSY', date, retryAfter: 30 };
      if (await store.get('pipeline:lease')) return { status: 'BUSY', date, retryAfter: 30 };
      if (!await store.claim('trigger:execution', owner, LEASE)) return { status: 'BUSY', date, retryAfter: 5 };
      const job = { status: 'RUNNING', date, owner, attempts: (previous?.attempts || 0) + 1,
        users: previous?.users ?? null, retryAt: null, error: null };
      try {
        await save(job); // Acknowledge only after durable admission.
      } catch (error) {
        await store.release('trigger:execution', owner);
        throw error;
      }
      const deadline = now() + RUN_WINDOW;
      const task = processUsers(job, deadline).catch(() => {
        job.error = 'BATCH_UNAVAILABLE';
        return pauseBatch(job, now() + 60000);
      }).finally(() => store.release('trigger:execution', owner)).catch(logError);
      tasks.add(task);
      task.then(() => tasks.delete(task));
      return { ...publicJob(job), status: 'ACCEPTED' };
    } finally {
      await store.release('trigger:admission', owner);
    }
  }

  return { trigger, status, waitForIdle: () => Promise.all([...tasks]) };
}
module.exports = { createTriggerRunner };
