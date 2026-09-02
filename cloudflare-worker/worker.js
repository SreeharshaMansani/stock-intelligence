/**
 * Cloudflare Worker — Stock Intelligence Scheduler
 *
 * Fires at 7:00, 7:10, 7:20 AM IST (Mon–Fri) via 3 cron triggers.
 * Each trigger retries 3 times with 10s gaps to handle Render cold-start.
 * The /api/cron-trigger endpoint is idempotent — pipeline only runs once per day
 * regardless of how many successful hits come through.
 */

const RENDER_URL = 'https://stock-intelligence-yjsf.onrender.com/api/cron-trigger';
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 10_000; // 10 seconds between retries

export default {
  // ── Cron handler ─────────────────────────────────────────────────────────
  async scheduled(event, env, ctx) {
    console.log(`[Scheduler] Cron fired at ${new Date().toISOString()}`);

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        const res = await fetch(RENDER_URL, {
          method: 'GET',
          signal: AbortSignal.timeout(15_000), // 15s per attempt
        });

        console.log(`[Scheduler] Attempt ${attempt}: HTTP ${res.status}`);

        if (res.ok) {
          const body = await res.text();
          console.log(`[Scheduler] Success! Response: "${body}"`);
          return; // Done — stop retrying
        }

      } catch (err) {
        console.log(`[Scheduler] Attempt ${attempt} error: ${err.message}`);
      }

      // Wait before next retry (skip wait after last attempt)
      if (attempt < MAX_ATTEMPTS) {
        await new Promise(r => setTimeout(r, RETRY_DELAY_MS));
      }
    }

    console.error(`[Scheduler] All ${MAX_ATTEMPTS} attempts failed.`);
  },

  // ── HTTP handler (required, just returns a status page) ──────────────────
  async fetch(request) {
    return new Response('Stock Intelligence Scheduler — OK', { status: 200 });
  },
};
