// Cron triggers retry to accommodate Render cold starts.

const RENDER_URL = 'https://stock-intelligence-yjsf.onrender.com/api/cron-trigger';
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 10_000;

export default {
  async scheduled() {
    console.log(`[Scheduler] Cron fired at ${new Date().toISOString()}`);

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        const res = await fetch(RENDER_URL, {
          method: 'GET',
          signal: AbortSignal.timeout(15_000),
        });

        console.log(`[Scheduler] Attempt ${attempt}: HTTP ${res.status}`);

        if (res.ok) {
          const body = await res.text();
          console.log(`[Scheduler] Success! Response: "${body}"`);
          return;
        }

      } catch (err) {
        console.log(`[Scheduler] Attempt ${attempt} error: ${err.message}`);
      }

      if (attempt < MAX_ATTEMPTS) {
        await new Promise(r => setTimeout(r, RETRY_DELAY_MS));
      }
    }

    console.error(`[Scheduler] All ${MAX_ATTEMPTS} attempts failed.`);
  },

  async fetch() {
    return new Response('Stock Intelligence Scheduler — OK', { status: 200 });
  },
};
