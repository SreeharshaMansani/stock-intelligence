# Stock Intelligence

This Node.js pipeline reads active companies from MongoDB `stocks_config`, fetches and caches IndianAPI evidence, computes the existing daily/five-session price direction, and produces detailed LLM explanations. A separate reviewer must approve the evidence-checked JSON before the report is saved and optionally emailed. LLM explanations are required. See [ARCHITECTURE.md](ARCHITECTURE.md) for the system diagram and recovery behavior.

Each company document needs a valid `ticker` and boolean `active: true` to be included. Optional `simple` provides the company lookup name and `aliases` is an array of alternative names used to match news. `query` is retained for compatibility but does not drive analysis. Duplicate active tickers and empty watchlists stop the run. The loader reads the current collection on every run and never changes company records.

Copy `.env.example` to `.env` and configure `INDIAN_API_KEY`, `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL`, and `MONGODB_URI`. The watchlist uses `MONGODB_DATA_DB_NAME`, falling back to the legacy `MONGODB_DB_NAME` or `stock_intelligence_data`. Keys are never included in prompts. The IndianAPI key is sent only in a header to an allowlisted host.

Lookup uses the ticker first. An explicit stock-not-found response permits one name fallback; every successful response must pass identity checks. `/stock` supplies company data, financials, corporate actions and news; `/historical_data` supplies daily closes; `/historical_stats` supplies ratios. No separate news request is made.

| Ordinary stock, without fallback or retries | IndianAPI calls |
| --- | ---: |
| Cold cache | 3 |
| Later run after snapshot expiry, ratios still valid | 2 |
| Rerun with all required responses still cached and valid | 0 |

Snapshots default to 60 minutes and ratios to 7 calendar days. Changed reported financials invalidate ratios early. The two-call path saves 33% versus three uncached calls; weekly refreshes still require three. ETFs skip corporate ratios; quote-only ETFs may require just one call. Missing/invalid history is not cached as valid data. Caches never manufacture session dates or returns.

News is limited to three matching items from the last three days. Relevant articles mentioning multiple companies are retained with attribution warnings; claims about other companies remain prohibited. Publisher articles are not downloaded: headline-only and provider-summary access is explicitly labeled.

Both AI calls receive the same facts, citation IDs, source text, dates, units and limitations. Prompts omit repeated source metadata; stored reports retain it. Company order is sorted in prompts while the report keeps watchlist order. Timeout/input-size tuning reuses an already approved analysis; model changes still invalidate it.

ETF names normalize ETF and Exchange Traded Fund without discarding issuer or asset names. A verified ETF without a provider exchange symbol can retain its exchange-specific snapshot quote; session date and returns remain unavailable. Unlabelled changes and technical averages are not substituted for historical returns. Operating-company financials and financial health are `NOT_APPLICABLE` for ETFs.

HTML and text reports show the latest price session directly from the data. ETF quotes without a timestamp explicitly say their date and time are unverified; this notice does not rely on LLM wording.

Price Momentum uses daily and five-session price direction. Financial observations compare available adjacent annual periods of the same metric and unit. Financial Health is currently `NOT_ASSESSED`: no sector-specific health rubric is configured, and price gains are never treated as evidence of financial health.

Generator and reviewer both return JSON only. Each request covers the whole watchlist: normally **one generation plus one review**, with **four total LLM attempts per run including transport retries** and at most **one content correction**. Code checks structure, company IDs, citations, quoted excerpts and section lengths. Factual judgments about numbers, periods, units and wording depend on the AI reviewer. Explanation limits are 120 words for the main review, 60 for news and 50 each for catalysts and watch-outs, with at most three cited claims per section. Missing evidence is stated explicitly.

MongoDB `pipeline_state` holds expiring provider caches and 48-hour checkpoints. An interrupted same-day run resumes its saved evidence and last successful AI stage. A reviewer failure therefore does not regenerate the draft or refetch data. Identical approved evidence, report date, prompt and model settings reuse the approved analysis with zero LLM calls. A new report date starts fresh collection. Rejected candidates are retained so identical reruns do not repeat exhausted corrections.

Quota/provider failures leave `AI_PENDING`; they never approve or email an unfinished explanation. Rerun `npm run run-now` to resume after the failure is resolved. `Retry-After` is honored; waits longer than 15 seconds are deferred to a later run. Authentication errors, unbounded quota errors and repeated transient failures stop further calls to that provider during the run. Company-specific collection errors leave explicit partial evidence and let other companies continue. Local and database locks prevent overlapping runs; new provider attempts stop after a 20-minute run deadline.

If no company has usable market, financial, news or event evidence, the run saves `DATA_PENDING` and makes no LLM calls. The next run attempts data collection again. A partial data outage still allows an explicitly incomplete report covering the available evidence.

Provider cooldowns are also persisted separately from report checkpoints. Reordering a watchlist or switching models on the same configured LLM endpoints/credentials does not clear a cooldown. IndianAPI and the LLM workflow have separate cooldowns; valid cached data remains usable. HTTP 429 follows `Retry-After`, or 60 seconds if absent; authentication failures and exhausted transient retries pause new requests for 60 seconds. Both LLM stages are required for approval, so a cooldown on either configured backend defers the LLM workflow. Dry-run cooldowns are in memory only. The four-attempt ceiling remains **per run**; a hard daily call ceiling is not yet implemented.

Keep the existing `LLM_*` settings to retain your model. Optional `REVIEW_LLM_*` overrides select a separate reviewer; a different endpoint requires its own key. Models must support the existing OpenAI-compatible chat-completions/JSON-object interface. No model is downloaded or switched automatically. Configure pacing, output limits and `LLM_MAX_INPUT_CHARS` for your provider's quota/context; the character limit is a guard, not an exact token calculation. Oversized batches stop pending and require configuration/watchlist adjustment; automatic batch splitting is not implemented.

The HTML renderer produces the report email. Production CLI and scheduled runs use the Resend transport and require `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, and comma-separated `REPORT_TO`. Environment values take precedence; missing values can come from the MongoDB `app_config` collection in the data database. Mail settings are validated before provider calls. Direct `run()` calls leave email disabled by default; `run({ emailEnabled: true })` loads the configured Resend sender. A custom `sendEmail` adapter may return `{ status: 'SENT', messageId }` instead.

`npm start` runs the HTTP trigger server. Set `CRON_SECRET` to 32–256 URL-safe characters and configure the same secret in the Cloudflare scheduler. The Worker calls the authenticated `/api/cron-trigger` endpoint and polls `/api/cron-status`; durable server state deduplicates scheduled attempts. `PORT` defaults to 3000 and `CRON_MAX_RUNS_PER_DAY` defaults to 3.

MongoDB `daily_reports` stores approved report JSON, HTML/text, cleaned evidence, computed insights, review history and delivery status **before sending email**. The analysis ID is a stable report ID; replaying it cannot overwrite an existing delivery outcome. A sender atomically claims `PENDING` as `SENDING` and receives `message.idempotencyKey` for provider-side deduplication where supported. Confirmed acceptance becomes `SENT`. An ambiguous result becomes `UNKNOWN`; a crash may leave `SENDING`. Neither is automatically resent. Check the mail provider and reconcile that report's delivery record before retrying it; no reconciliation UI is included. These guards avoid automatic duplicate attempts but do not promise exactly-once inbox delivery.

Production requires MongoDB before provider calls, including permission to create the `pipeline_state` TTL index. Dry-run reads the MongoDB watchlist and makes live provider calls, but uses isolated in-memory caches and checkpoints. It never writes to MongoDB, sends email, or resumes a previous production run. Routine tests use fixtures and mocked providers/storage.

```sh
npm test             # offline checks; no provider calls or database writes
npm run dry-run      # live data + generation/review; no email or database write
npm run verify-live  # dry-run with local .runtime/live-verification.json diagnostics
npm run run-now      # approved report to MongoDB, then Resend email
npm run test-email   # isolated report run that sends a real test email
npm start            # HTTP trigger server for scheduled runs
```
