// Weekday 07:00 IST with recovery triggers through 08:10. Server-side state deduplicates them.
export async function runScheduled(env, { fetchImpl = fetch, now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), maxDurationMs = 12 * 60000 } = {}) {
  const trigger = new URL(env.TRIGGER_URL);
  if (trigger.protocol !== 'https:' || trigger.username || trigger.password || trigger.search || trigger.hash ||
      trigger.pathname !== '/api/cron-trigger') throw new Error('TRIGGER_URL must be the HTTPS /api/cron-trigger endpoint');
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(env.CRON_SECRET || '')) throw new Error('CRON_SECRET is missing or invalid');
  const deadline = now() + maxDurationMs;
  const request = async (url, method, { wake = false } = {}) => {
    const requestDeadline = wake ? Math.min(deadline, now() + 180000) : deadline;
    const timeoutMs = wake ? 45000 : 15000;
    let lastFailure = 'retry deadline reached before a request could complete';
    for (let attempt = 0; attempt < 8 && now() < requestDeadline; attempt++) {
      let delay = 20000;
      try {
        const response = await fetchImpl(url, { method, redirect: 'manual',
          headers: wake ? { Accept: 'application/json' } : { Authorization: `Bearer ${env.CRON_SECRET}` },
          signal: AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, requestDeadline - now()))) });
        if ([400, 401, 403, 404].includes(response.status)) throw Object.assign(new Error(`Trigger configuration rejected (HTTP ${response.status})`), { terminal: true });
        lastFailure = `HTTP ${response.status}`;
        if (response.ok || response.status === 503) {
          const body = await response.json().catch(() => null);
          if (wake && response.ok && body?.status === 'OK' && body.service === 'stock-intelligence') return;
          if (!wake && (response.ok || body?.status === 'BUSY') && typeof body?.status === 'string' &&
              /^\d{4}-\d{2}-\d{2}$/.test(body.date || '')) return body;
          lastFailure += ' with an invalid scheduler response';
        }
        const seconds = Number(response.headers.get('retry-after'));
        if (seconds > 0) delay = Math.max(delay, seconds * 1000);
      } catch (error) {
        if (error.terminal) throw error;
        lastFailure = error.name === 'TimeoutError' ? 'request timed out' : 'fetch failed';
      }
      if (attempt === 7 || delay > 60000 || now() + delay >= requestDeadline) break;
      await sleep(delay);
    }
    throw new Error(`${method} ${url.pathname} failed: ${lastFailure}; a later cron may retry`);
  };
  await request(new URL('/healthz', trigger.origin), 'GET', { wake: true });
  let state = await request(trigger.href, 'POST');
  const statusUrl = new URL('/api/cron-status', trigger.origin);
  statusUrl.searchParams.set('date', state.date);
  trigger.searchParams.set('date', state.date);
  const recoverable = ['BUSY', 'NOT_STARTED', 'INTERRUPTED', 'PENDING'];
  while (['ACCEPTED', 'RUNNING', ...recoverable].includes(state.status) && now() + 30000 < deadline) {
    if (state.status === 'PENDING' && state.retryAt >= deadline) break;
    await sleep(30000);
    state = recoverable.includes(state.status) && (!state.retryAt || state.retryAt <= now())
      ? await request(trigger.href, 'POST') : await request(statusUrl.href, 'GET');
  }
  return state;
}

export default {
  async scheduled(_controller, env) {
    const state = await runScheduled(env);
    const { status, date, completed, failed, skipped, remaining, error } = state;
    console.log(JSON.stringify({ event: 'stock-report-trigger', status, date, completed, failed, skipped, remaining, error }));
  },
  async fetch() { return new Response('Stock Intelligence scheduler is configured through Cron Triggers.', { status: 200 }); },
};
