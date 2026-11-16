// Weekday 07:00 IST with 07:10 and 07:20 recovery triggers. Server-side state deduplicates them.
export async function runScheduled(env, { fetchImpl = fetch, now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), maxDurationMs = 12 * 60000 } = {}) {
  const trigger = new URL(env.TRIGGER_URL);
  if (trigger.protocol !== 'https:' || trigger.username || trigger.password || trigger.search || trigger.hash ||
      trigger.pathname !== '/api/cron-trigger') throw new Error('TRIGGER_URL must be the HTTPS /api/cron-trigger endpoint');
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(env.CRON_SECRET || '')) throw new Error('CRON_SECRET is missing or invalid');
  const deadline = now() + maxDurationMs;
  const request = async (url, method) => {
    for (let attempt = 0; attempt < 3 && now() < deadline; attempt++) {
      let delay = 10000;
      try {
        const response = await fetchImpl(url, { method, redirect: 'error',
          headers: { Authorization: `Bearer ${env.CRON_SECRET}` },
          signal: AbortSignal.timeout(Math.max(1, Math.min(15000, deadline - now()))) });
        if ([400, 401, 403, 404].includes(response.status)) throw Object.assign(new Error(`Trigger configuration rejected (HTTP ${response.status})`), { terminal: true });
        if (response.ok) {
          const body = await response.json();
          if (typeof body.status === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date || '')) return body;
        }
        const seconds = Number(response.headers.get('retry-after'));
        if (seconds > 0) delay = seconds * 1000;
      } catch (error) { if (error.terminal) throw error; }
      if (attempt === 2 || delay > 60000 || now() + delay >= deadline) break;
      await sleep(delay);
    }
    throw new Error('Trigger service did not confirm a valid response; a later cron may retry');
  };
  let state = await request(trigger.href, 'POST');
  const statusUrl = new URL('/api/cron-status', trigger.origin);
  statusUrl.searchParams.set('date', state.date);
  // Polling reads status only: it never starts another report or consumes stock/LLM quota.
  while (['ACCEPTED', 'RUNNING'].includes(state.status) && now() + 30000 < deadline) {
    await sleep(30000);
    state = await request(statusUrl.href, 'GET');
  }
  return state;
}

export default {
  async scheduled(_controller, env) {
    const state = await runScheduled(env);
    console.log(JSON.stringify({ event: 'stock-report-trigger', status: state.status, date: state.date, error: state.error || null }));
  },
  async fetch() { return new Response('Stock Intelligence scheduler is configured through Cron Triggers.', { status: 200 }); },
};
