# Stock Intelligence

Stock Intelligence reads each user's email and stocks from one MongoDB document. It collects IndianAPI evidence, calculates daily and five-session price direction, and asks a writer and reviewer to produce a cited report. It saves the report before emailing that user, then processes the next user. Partial reports label preliminary analysis and show a single notice when a company's analysis is unavailable. See [ARCHITECTURE.md](ARCHITECTURE.md) for the flow and recovery rules.

## Setup and watchlists

Use Node.js 22.20 or a newer Node.js 22 release and install with `npm ci`. Copy `.env.example` to `.env` and set `MONGODB_URI`, `INDIAN_API_KEY`, `LLM_API_KEY`, `LLM_BASE_URL` and `LLM_MODEL`. Configure Google sign-in below. The watchlist uses `MONGODB_DATA_DB_NAME`, the legacy `MONGODB_DB_NAME`, or `stock_intelligence_data`, in that order. Provider keys stay on the server.

The `user_watchlists` collection stores `{ id, email, active, stocks }`. Each stock has a `ticker` and can retain `simple` (a company or fund name) and `aliases`. Legacy `query` fields are ignored. Use the full company or fund name if a provider response needs name-based identity verification. The scheduler skips paused users and empty lists. New additions are limited to 50 stocks per user. Watchlists are managed on the web; the obsolete spreadsheet template has been removed.

For local use, leave `CRON_SECRET` blank; cron endpoints are disabled. Production uses `NODE_ENV=production` and requires the matching Worker secret. Run `npm start` and open `http://localhost:3000/watchlist` to manage the owner's list locally. Verify the owner's email, then add or remove stocks and pause or resume reports on that page. If your stocks still live in the old `stocks_config` collection, add them through the web interface before enabling the new scheduler. Cut over between reporting days so the old and new schedulers cannot both email a report for the same day.

For local report commands, set `OWNER_USER_ID` in `.env` to the `_id` of the owner's verified account in MongoDB's `user_watchlists` collection. Find the document by the email used during sign-in and copy the ID as text. For new accounts use the 24-character hex value inside `ObjectId(...)`. Existing UUIDs still work, and an existing account with `_id: "owner"` is used by default. The CLI reads that account and accepts only `--now`, `--dry-run`, `--now --test`, and `--help`.

For a legacy **string** `_id` containing exactly 24 hexadecimal characters, prefix the value with `string:` in `OWNER_USER_ID`. Also prefix any legacy string ID already starting with `string:` once more. This distinguishes those records from ObjectIds with the same text. Existing browser sessions must sign in again after this update because the earlier session format did not preserve that distinction.

Users sign in at /watchlist with a verified @gmail.com address. Sessions last 24 hours.

New watchlist entries require an NSE symbol such as `INFY.NS` or a BSE scrip code such as `500325.BO`. The aliases `.NSE` and `.BSE` are saved as `.NS` and `.BO`. Before saving, the server queries IndianAPI and checks that its exchange code matches. Ticker verification shares provider pacing and cooldowns with report collection. If verification is unavailable, the addition can be retried later.

## Google sign-in setup

Only verified personal Gmail accounts can sign in. Existing accounts are linked by verified email and then identified by Google subject.

1. Open [Google Cloud Console](https://console.cloud.google.com/), select or create the Stock Intelligence project and go to **Google Auth Platform → Branding**. Enter the app name, support address and developer contact.
2. Under **Audience**, choose **External** for Gmail users or **Internal** for a single Workspace organization. While testing, add an existing watchlist owner and a new account as test users. Under **Data Access**, select only `openid` and `email`. See [Google’s consent guide](https://developers.google.com/workspace/guides/configure-oauth-consent).
3. Select **Clients → Create client → Web application**. Register the callback URIs below exactly. Replace the deployment hostname if it differs. The server handles the redirect, so this flow needs no JavaScript origins. See [Google’s web client setup](https://developers.google.com/workspace/guides/create-credentials).

   ```text
   http://localhost:3000/api/watchlist/google/callback
   https://stock-intelligence-maof.onrender.com/api/watchlist/google/callback
   ```

4. Save the client ID and secret securely. Install dependencies with `npm ci`.
5. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `GOOGLE_REDIRECT_URI` in the local `.env` using the localhost callback. On Render, set these three variables in the web service’s Environment using the production callback. Never put the secret in Git, the browser or the Worker.
6. Run `npm run check-config`, `npm run check` and `npm start`. Open [the local watchlist](http://localhost:3000/watchlist). Check that an existing verified Gmail address opens the same stocks and a new one starts empty. Test sign-out, canceled consent and sign-out. Repeat on production after deployment. A redirect mismatch means the registered URI and the server setting differ, including scheme, port, path or trailing slash.
7. When ready, publish the external app under **Audience** and complete any verification Google requests. The server uses the [OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect) subject for subsequent sign-ins.

## Evidence and review

Lookup uses the ticker first. An explicit stock-not-found response permits one name fallback; every successful response must pass identity checks. `/stock` supplies company data, financials, corporate actions and news; `/historical_data` supplies daily closes; `/historical_stats` supplies ratios. No separate news request is made.

Fresh collection uses up to three IndianAPI calls for an ordinary NSE stock, excluding lookup fallback and retries. ETFs skip corporate ratios. Raw responses stay in memory for collection, and each report date starts with fresh data. Collection saves each completed company's processed evidence as `DATA_COLLECTING`, so a timeout resumes with the unfinished company instead of starting the list again. A canceled in-flight company is retried. Once collection finishes, a same-day run can reuse the `AI_PENDING` evidence checkpoint or an already completed report. If every company lacks usable evidence, `DATA_PENDING` still recollects on the next attempt.

News is limited to three matching items from the last three days. Relevant articles mentioning multiple companies are retained with attribution warnings; claims about other companies remain prohibited. Publisher articles are not downloaded: headline-only and provider-summary access is explicitly labeled.

Both AI calls receive the same facts, citation IDs, source text, dates, units and limitations. Prompts omit repeated source metadata, which stored reports retain. Prompts sort companies by ID while the report keeps watchlist order. Before a report is saved, changing models starts a distinct analysis and transport tuning can reuse the existing checkpoint.

ETF names normalize ETF and Exchange Traded Fund without discarding issuer or asset names. A verified ETF without a provider exchange symbol can retain its exchange-specific snapshot quote; session date and returns remain unavailable. Unlabelled changes and technical averages are not substituted for historical returns. Operating-company financials and financial health are `NOT_APPLICABLE` for ETFs.

HTML and text reports show the latest verified price session. A missing close or an omitted weekday makes the affected return unavailable. This conservative check can also suppress a return across a market holiday. For `.BO` tickers, the report uses an available BSE quote and leaves daily and five-session returns unavailable. The historical price feed uses an NSE symbol and does not accept an exchange parameter. Snapshot quotes without a timestamp are explicitly marked unverified. [IndianAPI historical price reference](https://pro.indianapi.in/)

Price Momentum uses daily and five-session price direction. Financial observations compare available adjacent annual periods of the same metric and unit. Financial Health is currently `NOT_ASSESSED`: no sector-specific health rubric is configured, and price gains are never treated as evidence of financial health.

Generator and reviewer both return JSON only. Normally one generation and one review cover the watchlist. Oversized requests split at company boundaries within the same four writer and three reviewer attempts. If one company alone exceeds the character limit, the scheduler records INPUT_LIMIT and continues to the next user. Shared runtime JSON holds each company's draft, acceptance marker, review issues and readiness for review. Sequential awaited calls give only one role access at a time; the MongoDB lease prevents overlapping production pipelines. Only unaccepted companies are retried. The writer makes the initial draft, then the reviewer leads the correction loop once a valid draft is ready. The saved analysis allows **four writer attempts and three reviewer attempts, including transport retries**, and stops early when all companies are accepted. When all seven calls are used and the writer goes last, the final correction goes into the partial report if it passes the JSON and evidence checks and does not repeat a claim from a rejected section. The email labels it as preliminary analysis. The old `LLM_MAX_ATTEMPTS` setting is no longer used. Code checks structure, company IDs, citations, quoted excerpts and section lengths. Factual judgments depend on the AI reviewer. Explanation limits remain 120 words for review, 60 for news and 50 each for catalysts and watch-outs, with at most three claims per section.

MongoDB `pipeline_state` holds 48-hour checkpoints and expiring provider cooldowns. Each attempt is reserved before its provider call; drafts and verdicts are saved before the next stage. Resuming retains role counters and accepted companies. A malformed reviewer response retries review of the same draft. Completed `APPROVED` and `PARTIAL` analyses are reused for identical evidence, report date, prompt and model settings. The saved JSON records review status. The email distinguishes available, preliminary, and omitted analysis.

Quota/provider failures pause at `AI_PENDING` while attempts remain; rerun `npm run run-now` to resume. Reaching a role's limit completes a `PARTIAL` report when outstanding companies cannot progress. Rejected text is never presented as approved analysis. `Retry-After`, provider cooldowns and the 20-minute run deadline remain enforced. Company-specific collection errors retain available evidence from other companies. The MongoDB lease prevents overlapping production runs.

If no company has usable market, financial, news or event evidence, the run saves `DATA_PENDING` and makes no LLM calls. If the market-data provider supplied a cooldown, the next scheduled attempt waits for it. A partial data outage still allows an explicitly incomplete report covering the available evidence.

Provider cooldowns are persisted separately from report checkpoints. Reordering a watchlist or switching models on the same endpoints/credentials does not clear a cooldown. Writer and reviewer provider identities are recorded separately; changing one provider does not clear the other provider's cooldown. Both configured AI providers must be available before new AI calls proceed, and the same seven-call budget covers both roles. IndianAPI and LLM cooldowns are separate. HTTP 429 follows `Retry-After`, or 60 seconds if absent; authentication failures and exhausted transient retries pause new requests for 60 seconds. Dry-run cooldowns are in memory only. The seven-call ceiling applies to each saved analysis, including resumed attempts; a hard daily ceiling across different analyses is not implemented.

The writer is Qwen 3.8 27B (`LLM_MODEL=qwen/qwen3.8-27b`) and the reviewer is GPT-OSS 120B (`REVIEW_LLM_MODEL=openai/gpt-oss-120b`). Set `LLM_BASE_URL=https://api.groq.com/openai/v1` and `LLM_API_KEY` to your Groq key. The reviewer can reuse that key on the same endpoint or use `REVIEW_LLM_API_KEY`. On an existing Render service, set these values in the service environment. Both models need OpenAI-compatible Chat Completions with JSON mode. `LLM_MAX_WAIT_MS` defaults to a 60-second maximum wait for an eligible retry. Tune pacing, output limits and `LLM_MAX_INPUT_CHARS` for your provider's limits. Oversized batches pause until you adjust the configuration or watchlist.

## Delivery and scheduled runs

By default the CLI and scheduler store reports in MongoDB with delivery DISABLED. For optional email, enable the Gmail API and separately authorize the sending account with the same OAuth client for offline access to https://www.googleapis.com/auth/gmail.send. Set GMAIL_REFRESH_TOKEN only on the server. User login never requests permission to send mail. The test-email command requires sender authorization.

MongoDB `daily_reports` stores the first completed report for each user and date before any email attempt. Later executions use that saved report even if tickers, models or evidence change that day. Just before claiming delivery, the sender rechecks the user's active status, nonempty watchlist and delivery address in MongoDB. The sender atomically claims `PENDING` as `SENDING` and records the report ID locally. Gmail has no provider idempotency guarantee. Pausing cannot recall a send already in progress. Provider acceptance becomes `SENT`. Check Gmail before reconciling `UNKNOWN` or an interrupted `SENDING` record. Automatic recovery leaves these states alone.

Deploy one Render Web Service using `render.yaml`, or configure the existing service with build command `npm ci --ignore-scripts && npm run check` and start command `npm run check-config && npm start`. Set the environment variables from `.env.example`, use `/healthz` for the health check, and use its HTTPS URL for `/watchlist`. The package pins the supported Node.js major; an existing Render `NODE_VERSION` override takes precedence and must also select a supported version. The MongoDB user needs read/write permissions and permission to create indexes for `pipeline_state`, `watchlist_auth` and `user_watchlists`. Render's free service can take about a minute to wake after 15 minutes of inactivity. All state needed for recovery lives in MongoDB. [Render free service behavior](https://render.com/docs/free), [Node version selection](https://render.com/docs/node-version)

Before pushing, run `npm run check`, `npm run check-config`, and `npm audit --omit=dev --audit-level=high`. The configuration check is offline: it validates required settings without displaying secrets, querying MongoDB, sending email, or making provider requests. It does not establish database permissions, API quota, or Gmail sender verification. The `Verify` GitHub workflow runs syntax checks, the offline test suite and the dependency audit. The Render blueprint waits for passing CI checks before automatic deployment. For an existing Render service, apply these settings to that service rather than creating a second scheduler backend. [Render blueprint reference](https://render.com/docs/blueprint-spec)

Cut over between reporting days with the old scheduler disabled. Deploy the backend first, verify `/healthz` and `/watchlist`, then configure and deploy the Worker with the matching secret and the actual HTTPS trigger URL. `/healthz` checks HTTP liveness only. Sign in again, confirm the saved stock list, and configure `OWNER_USER_ID` if using local report commands. `npm run dry-run` and `npm run verify-live` consume live provider quota; `npm run test-email` sends a real email. Enable the scheduled Worker only after those intended live checks and sender verification are complete. Never commit `.env`, Worker `.dev.vars`, or local diagnostics.

Set the same `CRON_SECRET` (32–256 URL-safe characters) on Render and the Cloudflare Worker. Set the Worker's `TRIGGER_URL` to the Render HTTPS `/api/cron-trigger` URL. One Worker starts at 07:00 IST on weekdays, with recovery checks at 07:10, 07:20, 07:30, 07:50 and 08:10. Each invocation retries cold starts, polls `/api/cron-status`, and can request a recovery execution when due. It polls for up to 12 minutes, so later checks can pick up work still running when an earlier invocation ends. [Cloudflare Worker limits](https://developers.cloudflare.com/workers/platform/limits/)

Each backend execution has a 20-minute window. Shutdown or expiry stops market-data and AI requests, and the next execution resumes from MongoDB. `CRON_MAX_RUNS_PER_DAY` defaults to three executions. Later executions reuse the same ordered list and skip completed, failed and skipped entries. `ATTEMPT_LIMIT` means the batch still has unfinished work after using its execution limit. If a cooldown extends past the recovery schedule, an authenticated `POST /api/cron-trigger` can resume the batch when it becomes due, within the same daily limit.

Waiting for a manual pipeline's lease does not consume a scheduler execution. If a race acquires that lease after admission and before any actual pipeline work, the batch returns to pending without using its daily allowance. Batch membership now uses `daily-users:v2` to preserve account ID types; old v1 snapshots are not resumed. This rebuilds membership at cutover, while existing saved reports and delivery claims still prevent duplicate sends for unchanged account IDs. Deploy between reporting days as described above.

```sh
npm test             # offline suite using in-memory storage and fake providers
npm run check        # JavaScript syntax checks and the offline test suite
npm run check-config # offline configuration validation; never prints secret values
npm run dry-run      # live data + generation/review; no email or database write
npm run verify-live  # dry-run with local .runtime/live-verification.json diagnostics
npm run run-now      # completed report to MongoDB, then optional Gmail delivery
npm run test-email   # isolated report run that sends a real test email
npm start            # watchlist website and scheduled-report API
```
