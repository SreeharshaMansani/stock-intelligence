'use strict';
const { randomUUID } = require('node:crypto');
const RETENTION = 3 * 86400000;
const LEASE = 30 * 60000;
const TERMINAL = new Set(['COMPLETE', 'REJECTED', 'DELIVERY_UNCONFIRMED']);

function createTriggerRunner({ store, execute, now = Date.now, timezone = 'Asia/Kolkata', maxRunsPerDay = 3,
  logError = () => console.error('[Trigger] Could not persist execution outcome; inspect durable state') }) {
  const tasks = new Set();
  const today = () => new Date(now()).toLocaleDateString('en-CA', { timeZone: timezone });
  const jobKey = date => `daily-trigger:${date}`;
  const publicJob = job => ({ status: job.status, date: job.date, attempts: job.attempts || 0,
    reportId: job.reportId || null, delivery: job.delivery || null, error: job.error || null,
    retryAt: job.retryAt || null, apiAttempts: job.apiAttempts || null });

  async function status(date = today()) {
    const job = await store.get(jobKey(date));
    if (!job) return { status: 'NOT_STARTED', date, attempts: 0 };
    if (job.status === 'RUNNING' && (await store.get('trigger:execution'))?.owner !== job.owner) {
      return publicJob({ ...job, status: 'INTERRUPTED' });
    }
    return publicJob(job);
  }

  async function trigger() {
    const date = today(), owner = randomUUID();
    if (!await store.claim('trigger:admission', owner, 60000)) return { status: 'BUSY', date, retryAfter: 5 };
    let executionClaimed = false, started = false;
    try {
      const previous = await store.get(jobKey(date));
      if (previous && TERMINAL.has(previous.status)) return publicJob(previous);
      const active = await store.get('trigger:execution');
      if (active) return previous?.status === 'RUNNING' && previous.owner === active.owner
        ? publicJob(previous) : { status: 'BUSY', date, retryAfter: 30 };
      if (previous?.retryAt > now()) return publicJob({ ...previous, status: 'DEFERRED' });
      if ((previous?.attempts || 0) >= maxRunsPerDay) return publicJob({ ...previous, status: 'ATTEMPT_LIMIT' });
      executionClaimed = await store.claim('trigger:execution', owner, LEASE);
      if (!executionClaimed) return { status: 'BUSY', date, retryAfter: 5 };
      const job = { status: 'RUNNING', date, owner, attempts: (previous?.attempts || 0) + 1,
        startedAt: now(), leaseExpiresAt: now() + LEASE };
      await store.set(jobKey(date), job, RETENTION); // Acknowledge only after durable admission.
      const task = Promise.resolve().then(() => execute()).then(async result => {
        if (!result.stored || result.delivery?.status !== 'SENT') throw Object.assign(new Error('Delivery incomplete'), { code: 'DELIVERY_UNCONFIRMED' });
        try {
          await store.set(jobKey(date), { ...job, status: 'COMPLETE', finishedAt: now(), reportId: result.reportId,
            delivery: { status: 'SENT', messageId: result.delivery.messageId }, apiAttempts: result.apiAttempts }, RETENTION);
        } catch {
          // A sent report must not become a retryable job merely because its final status write failed.
          throw Object.assign(new Error('Daily completion was not recorded'), {
            code: 'DELIVERY_UNCONFIRMED', reportId: result.reportId, apiAttempts: result.apiAttempts,
          });
        }
      }).catch(async error => {
        const known = ['AI_PENDING', 'DATA_PENDING', 'REVIEW_EXHAUSTED', 'DELIVERY_UNCONFIRMED',
          'EMAIL_CONFIG_ERROR', 'STATE_UNAVAILABLE', 'REPORT_STORAGE_FAILED'];
        const code = known.includes(error.code) ? error.code : 'RUN_FAILED';
        const state = code === 'REVIEW_EXHAUSTED' ? 'REJECTED' : code === 'DELIVERY_UNCONFIRMED' ? code
          : ['AI_PENDING', 'DATA_PENDING'].includes(code) ? code : 'FAILED';
        await store.set(jobKey(date), { ...job, status: state, finishedAt: now(), error: code, reportId: error.reportId || null,
          retryAt: TERMINAL.has(state) ? null : error.retryAt || now() + 60000,
          apiAttempts: error.apiAttempts || null }, RETENTION);
      }).finally(() => store.release('trigger:execution', owner)).catch(logError);
      tasks.add(task);
      task.then(() => tasks.delete(task));
      started = true;
      return { ...publicJob(job), status: 'ACCEPTED' };
    } finally {
      try { if (executionClaimed && !started) await store.release('trigger:execution', owner); }
      finally { await store.release('trigger:admission', owner); }
    }
  }

  return { trigger, status, waitForIdle: () => Promise.all([...tasks]) };
}
module.exports = { createTriggerRunner };
