# Stock Intelligence rewrite plan

This records the agreed scope, implementation and local handoff.

## Goal

One scheduled Worker triggers the backend. The backend reads each user's email and stock list from MongoDB, completes that user's data collection, writer, reviewer, report storage and email delivery, then moves to the next user. A failure for one user is recorded without silently mixing users' data or preventing later users from running.

## Agreed requirements

- MongoDB is the only source associating a recipient email with that user's stock list. Do not use a shared `REPORT_TO` list or put recipient addresses in environment variables.
- Keep the optional Gmail refresh token in the server environment. Use it to send a separate report to each user's MongoDB email address.
- Manage all watchlists through the verified web interface. The owner can use the local instance. The CLI only runs reports and reads the owner's saved list from MongoDB.
- Process users sequentially for now. Scalability and concurrent user processing are later decisions.
- Preserve stock evidence, ETF handling, report formatting, MongoDB checkpoints, request limits, scheduled triggering and duplicate email protection unless a specific change is agreed.
- The writer and reviewer exchange JSON through application-controlled runtime state. The application awaits each call and checkpoint write before the other role reads it. Existing pipeline locks prevent overlapping runs.
- Reviewer acceptance is explicit for each company. Retry only unaccepted companies. Allow at most four writer attempts and three reviewer attempts per saved analysis, counting transport attempts. Stop when all are accepted or the limit is reached. A valid final writer correction after all reviewer attempts is labeled and retains `accepted: false` in a partial report.
- Completed partial reports clearly mark unaccepted companies and omit their rejected AI prose. Verified market data can still be shown. Save the completed report before sending email.
- Keep regression tests offline. Live integration checks are separate from the standard test suite.

## Implementation order

1. **Confirm the data shape.** Define one user record with a stable user ID, normalized email, active flag and stock tickers. Decide how existing `stocks_config` rows map to the owner's record. Use one database lookup to obtain a user's email and list together.
2. **Make one-user execution explicit.** Pass a user record into the report pipeline instead of loading the global watchlist inside it. Include the user ID in cache, checkpoint, run-lock and report identity so one user's evidence or delivery state cannot be reused for another.
3. **Simplify email delivery.** Read the recipient from that user record and the optional Gmail refresh token from the environment. Send one report to one recipient. Keep the stored report ID as the idempotency key and retain the existing `PENDING`/`SENDING`/`SENT`/`UNKNOWN` rules.
4. **Run all users from one trigger.** Load active users, process them sequentially and record each outcome. Keep one scheduled Worker call. Make its status show how many users completed, failed or remain; do not let a single user failure silently abort everyone else.
5. **Build the management interface.** Provide Google sign-in, view/add/remove tickers and pause/resume controls. The backend derives the user from the verified session. The owner uses these same controls through the local web interface.
6. **Review the AI loop and output.** Reconcile the current in-progress JSON/checkpoint changes with the per-user pipeline. Ensure writer/reviewer attempt counters survive reruns, accepted companies stay fixed and partial reports display accurate markers.
7. **Review deployment and documentation.** The static interface may use Render Static Site; the Node API may use Render Free Web Service and MongoDB for durable state. Allow for Render cold starts and the Worker polling deadline. Keep API and optional Gmail refresh tokens server-side. Update setup and operations documentation.

## Batch plan for multiple sessions

Use these batches in order when the rewrite spans sessions. Each batch groups files that need to change together so their callers stay compatible. Keep individual diffs small enough to review. If a batch is too large, stop at a working boundary inside it and finish that batch before starting the next.

| Batch | Files | Ready for review when |
| --- | --- | --- |
| 1. User watchlists | `src/watchlist.js`, `src/mongoClient.js` if needed | The MongoDB record and owner migration approach are documented. The new lookup can return one user's ID, email and stocks together while existing callers still work. |
| 2. One user's report and email | `index.js`, `src/email.js`, `src/mongo.js`, `src/reportDelivery.js`, `src/runtimeState.js` and their entry points as needed | The caller supplies a user, and checkpoints and delivery identify that user. The report goes only to their MongoDB address, using the server's optional Gmail refresh token. |
| 3. AI review and output | `src/reviewLoop.js`, `src/evidenceReview.js`, `src/reportHtml.js`, `src/requestBudget.js` and `src/llm.js` as needed | Saved approvals and attempt counts survive a resume. Partial reports identify unaccepted companies and omit their rejected prose. |
| 4. Scheduled runs | `dashboard-server.js`, `src/triggerRunner.js`, `cloudflare-worker/worker.js` as needed | One Worker trigger processes users in order. A failed user is recorded, and a resumed run can skip users it already completed. |
| 5. Watchlist editing | `src/watchlist.js`, watchlist API and frontend files | A verified web session can view and edit only its own list. `src/cli.js` dispatches report commands against the saved owner account. |
| 6. Integration and docs | `README.md`, `ARCHITECTURE.md`, `.env.example`, startup scripts and deployment config as needed | The documented commands and settings match the code, including the Render startup delay and scheduled resume behavior. |

Stock collection and calculations get a separate cleanup batch only if needed. Review `src/indianApi.js`, `src/stock.js`, `src/newsEvidence.js`, `src/reportInsights.js` and `src/trading.js` in small groups while preserving their existing outputs.

### Session handoff

- At the start, read this plan and check `git status --short` and the current diff. Preserve unrelated edits and resume from the last recorded checkpoint.
- At the end, record the batch, changed files, what works by inspection, any known gaps, what was verified, whether the user reviewed it, and the next concrete step. Keep this entry even when a session stops partway through a batch.

**Current checkpoint:** Batches 1–6 are implemented locally. `watchlistAuth.js`, `watchlistHttp.js` and `src/watchlist-ui/` implement Google sign-in and watchlist management. The CLI accepts report commands and selects the owner's saved web account by `OWNER_USER_ID`. `index.js`, `mongo.js`, `email.js` and the AI modules handle isolated report execution and delivery. `dashboard-server.js`, `triggerRunner.js` and the Cloudflare Worker handle the sequential batch and recovery. The README, architecture and environment example describe the rollout.

Static syntax and diff checks passed. The local browser preview was declined. Live verification and deployment are pending. Before enabling the new scheduler, verify the owner's saved list in the web interface and schedule the cutover between reporting days.

Follow-up audit tightened batch recovery, provider deadlines, and delivery. The Worker has recovery checks through 08:10 IST, and the backend waits for known market-data cooldowns before resuming affected users. Shutdown and the batch cutoff cancel market-data and AI requests. Before delivery, the pipeline checks the user's current MongoDB address and eligibility. A failed delivery-state write is rechecked from the saved report without sending again if the claim was already recorded.

The file-by-file audit removed the unused delivery wrapper branch and the unused news discovery field. The reviewer now receives the evidence object directly. `.BO` reports use an available verified BSE quote with returns left unavailable. Malformed provider rows and calendar dates are excluded where they are read.

The earlier file-by-file audit checked JavaScript syntax, package and Worker configuration, the former workbook container and whitespace. The offline test suite covers report isolation, delivery recovery, AI review, scheduler, watchlist access and provider behavior. Run `npm run check` for the current test count and results. The unused workbook has since been removed.

## Batch 1 data shape and owner setup

The MongoDB data database stores one document per user in `user_watchlists`. Web sign-up generates an ObjectId and creates a unique index on normalized email. An owner account previously saved with `_id: "owner"` remains valid. Ambiguous legacy string IDs use an escaped `string:` prefix in application IDs; they are never reinterpreted as ObjectIds.

```json
{
  "_id": "owner",
  "email": "owner@example.com",
  "active": true,
  "stocks": [
    { "ticker": "EXAMPLE.NS", "simple": "Example", "aliases": ["Example Ltd"] }
  ]
}
```

`stocks` contains the selected companies. Each entry requires a ticker and can carry `simple` and `aliases`. The unused legacy `query` field is ignored without changing stored records. `loadUserWatchlist` reads one document by `_id` and returns `{ userId, email, active, companies }`, with `companies` in the existing pipeline format. A missing ID returns `null`. Paused users and empty lists can be loaded for management. Report callers should skip paused users and empty lists.

Use `/watchlist` to verify the owner's email and enter stocks from any legacy list. Set `OWNER_USER_ID` to the web account's MongoDB `_id` for local reports. The previous terminal editing and migration commands have been removed.

## Implementation decisions

- Google verifies Gmail identities and issues a signed ID token. The server creates a 24-hour session.
- The configured server LLM keys are shared. User-supplied keys remain a future decision.
- Scheduled execution resumes the same durable daily batch across 20-minute execution windows. Completed, skipped and terminally failed users remain recorded.
- The first stored report per user and date is the delivery source for all regular reruns. Local test-email runs have an isolated ID.

## Review boundary

The release audit added regression fixes for typed account/session IDs, browser recovery after successful verification, scheduler lease contention, per-company collection checkpoints, provider-specific cooldowns, and impossible news dates. It removed unused stock metadata, the legacy normalized query field, and the unused spreadsheet template. GitHub verification, a Render blueprint, and offline syntax/configuration checks are included. Existing untyped sessions must sign in again, and v1 batch snapshots are replaced by typed v2 membership at cutover. The sender remains blank by user request; configure it and the matching backend/Worker cron secret before deployment. The online dependency audit has not completed because network permission was declined; CI will run it on push.

Final local verification: `npm run check` passed JavaScript syntax checks and all 58 offline tests. A real local HTTP smoke check passed for health, watchlist assets, authentication boundaries and unknown routes. YAML parsing, package/lock metadata consistency, Git whitespace checks and tracked-file secret-pattern checks passed. `npm run check-config` correctly reports the missing sender and cron secret; live provider access and deployment have not been exercised.

The full rewrite was authorized as one local change. Review the diff and follow the rollout steps before enabling live scheduling.
