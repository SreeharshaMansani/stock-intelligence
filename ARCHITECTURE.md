# Report pipeline architecture

The writer is Qwen 3.8 27B (`qwen/qwen3.8-27b`) and the reviewer is GPT-OSS 120B (`openai/gpt-oss-120b`). Both use Groq's Chat Completions interface at `https://api.groq.com/openai/v1`. Configure the writer with `LLM_API_KEY`. The reviewer can use `REVIEW_LLM_API_KEY` or share the writer's key when both use the same endpoint.

```mermaid
flowchart TD
  W[Cloudflare Worker] --> Q[Backend saves ordered list of active user IDs]
  Q --> A[Load one MongoDB user with email and stocks]
  A --> L[Validate settings and acquire pipeline lease]
  L --> Z{Daily report already stored?}
  Z -->|Yes| J
  Z -->|No| S{Saved evidence checkpoint?}
  S -->|Yes| D
  S -->|No| B[Fetch fresh IndianAPI responses]
  B --> C[Clean identity, dates, numbers and sources]
  C --> D[Existing daily and five-session changes; financial observations]
  D --> CP[Save evidence snapshot and resume AI checkpoint]
  CP --> AC{Identical completed analysis?}
  AC -->|Yes| I
  AC -->|No| R{Validated draft saved?}
  R -->|Yes| G
  R -->|No| E[Qwen writes for pending companies]
  E --> F[Strict JSON and evidence validation]
  F -->|Pass and review attempts remain| G[GPT-OSS reviewer: explicit acceptance per company]
  F -->|Seventh call passes validation| FC[Include final writer correction]
  FC --> I
  F -->|Fail| H{Correction budget remains?}
  G -->|Reject| H
  H -->|Yes: writer attempts remain| E
  H -->|No| X[PARTIAL: omit unaccepted AI text and mark companies]
  X --> I
  E -->|Provider failure with attempts remaining| P[AI_PENDING: resume saved state and counters]
  G -->|Provider failure with attempts remaining| P
  G -->|Invalid JSON, review attempts remain| G
  G -->|Review attempts exhausted| X
  P --> CP
  G -->|Approve| I[Render HTML in application code]
  I --> K[Store completed report and pending delivery in MongoDB]
  K --> J[Atomically claim delivery and send when configured]
  J --> O[SENT or UNKNOWN]
  A --> NEXT[Record skipped or failed users as needed]
  O --> NEXT
  NEXT -->|Next eligible user| A
```

## Stage contracts

| Stage | Module | Output / responsibility |
| --- | --- | --- |
| Input | `watchlist.js` | Load a user ID, email, active flag and normalized stock configuration from one document |
| Management | `watchlistHttp.js`, `watchlistAuth.js`, `watchlist.js` | Verify email ownership and restrict web edits to the session user |
| Scheduling | `dashboard-server.js`, `triggerRunner.js`, `cloudflare-worker/worker.js` | Admit and resume one daily batch with durable progress per user |
| Acquisition | `indianApi.js`, `stock.js` | Identity-checked responses; company-specific prices, dated facts, news, events and diagnostics |
| State and request limits | `runtimeState.js`, `requestBudget.js` | Expiring checkpoints, MongoDB lease, durable provider cooldowns, pacing, bounded retries and per-run attempt ceilings |
| Cleaning and insights | `reportInsights.js` | Finite prices; deduplicated own-company evidence; price momentum and comparable annual financial observations |
| Generation | `llm.js`, `evidenceReview.js` | Compact evidence payload without discarding facts, then detailed JSON claims citing original evidence |
| Validation and review | `reviewLoop.js` | Structural/evidence checks followed by a separate semantic review request |
| Presentation | `reportHtml.js`, `reportChanges.js` | Escaped HTML, price-session notice, partial/unaccepted markers and changes since the user's last regular report |
| Email | `email.js`, `reportDelivery.js` | Gmail API transport for production CLI/scheduled runs; `index.js` validates settings before collection |
| Storage | `mongo.js` | Idempotent completed-report write before email, atomic delivery claim and persistent outcome |

## Terms and JSON boundaries

Use two labels: **Price Momentum** and **Financial Health**. They may be displayed together but must not be merged into a single score.

Price Momentum is `STRENGTHENING` when daily and five-session changes are positive, `WEAKENING` when both are negative, `MIXED` otherwise, and `UNAVAILABLE` if required prices are absent. This is a limited price-direction rule, not a forecast.

Financial Health remains `NOT_ASSESSED`. The future vocabulary can be Healthy / Mixed / Weak / Insufficient Data once sector-appropriate criteria, required coverage, freshness, and ETF applicability are defined. Until then, the LLM may summarize cited financial observations but cannot manufacture a health rating.

Generator JSON has exactly `companies`, containing `company_id`, `review`, `news`, `catalysts`, and `watch_out_for`. Each section contains `{ text, evidence }` claims. Computed insights remain in the evidence envelope and stored stock objects; they are not arbitrary LLM-generated ratings. Code displays missing sections as unavailable or none verified.

Reviewer JSON has `companies`, each containing `company_id`, `accepted` and `issues`. Each issue has `field` and `reason`. Every requested company must appear exactly once; acceptance requires an empty issues array. Missing or malformed verdicts do not imply approval. Optional `REVIEW_LLM_*` settings select another reviewer.

Shared runtime JSON contains `companies: [{ company_id, draft, accepted, needsReview, issues }]`, role counters and attempt history. The application awaits each writer/reviewer call and checkpoint write before proceeding, so the roles never access mutable state concurrently. Existing pipeline locks protect against overlapping runs. Accepted companies are retained, and only pending companies enter later prompts. Final report JSON adds overall `APPROVED`/`PARTIAL` status and per-company acceptance markers. A valid seventh-call correction has `finalCorrection: true` and retains `accepted: false`. Other unaccepted sections stay empty.

## Retry and failure rules

- An initial writer call produces a draft, and the reviewer goes first in the correction loop once a valid draft is available. The maximum is **four writer attempts and three reviewer attempts** per saved analysis, including transport retries. Counters survive reruns and are reserved before calls. If the seventh call is a writer correction, the report includes each company that passes validation and labels it as preliminary analysis in the email.
- Invalid drafts consume writer attempts; malformed verdicts consume reviewer attempts without regenerating valid drafts. Reviewer rejection sends only unaccepted companies back to the writer. Every new draft is checked again.
- Provider failures and run deadlines can pause at `AI_PENDING` while attempts remain. Resume uses the saved evidence, drafts, acceptance markers and counters. When remaining work cannot progress within a role's limit, finalize a `PARTIAL` report; stop early if all companies are accepted.
- Transient failures permit one bounded retry per request, within the shared attempt cap. The LLM waits up to `LLM_MAX_WAIT_MS` (60 seconds by default) when a rate-limited request supplies an eligible retry time. Longer cooldowns are saved for later runs.
- Provider cooldowns are stored independently of the report key, so new reports/model choices using the same configured endpoints and credentials cannot bypass them. Cached responses and approved analyses do not consume provider requests. Quota windows follow `Retry-After`; authentication failures and exhausted transient retries use a 60-second cooldown.
- Completed approved or partial analysis is reused only for identical evidence, prompt, date and model settings. Exhausted attempts are not reset on identical reruns while the checkpoint remains valid.
- Missing information may remain empty, producing a clearly marked partial report after review. Unsupported claims block approval.
- If every company lacks usable evidence, save `DATA_PENDING` and skip the LLM entirely. The next run recollects data instead of explaining an empty snapshot.
- A known market-data cooldown schedules that user's retry for the provider's retry time. Deadline expiry or server shutdown cancels in-flight market-data and LLM requests and stops admission of new users. Recovery uses any saved data and role-attempt reservations. A Gmail API submission already in progress retains its delivery-state protections.
- Each completed company is checkpointed as `DATA_COLLECTING`. A canceled in-flight company is not marked complete; recovery continues from the saved prefix of the same ordered watchlist. Once all companies are collected, the normal evidence gate and `AI_PENDING` checkpoint apply. Zero usable evidence still becomes `DATA_PENDING` and is recollected.
- LLM cooldowns are keyed by each provider's host and credential identity, so replacing the reviewer cannot bypass the unchanged writer's cooldown or vice versa. The existing combined key is also read while its saved cooldown remains valid. Both configured providers' cooldowns are checked before each call; the shared seven-attempt ceiling remains unchanged.
- Completed partial reports may be stored and emailed. A seventh-call correction can appear as preliminary analysis only after a previous verdict and only if it omits all repeated claims from rejected sections. Companies without an approved draft or a valid final correction show verified market data and an analysis-unavailable notice.
- MongoDB must be available before production provider calls. Checkpoint writes fail closed. `pipeline_state` has a TTL index and reads exclude expired records. Processed evidence can be reused through 48-hour checkpoints partitioned by user and report date. Raw IndianAPI responses stay in memory during collection. Completed reports retain delivery state and generated content. The global database lease prevents local and scheduled report pipelines from overlapping across processes.
- When GPT rejects a batch and Qwen's correction attempt is reserved, a transaction updates the checkpoint and increments the shared `pipeline_counters.reviewer_rejections_to_writer` document.
- Dry-run reads the MongoDB watchlist only, uses isolated in-memory checkpoints, and returns completed JSON, HTML, call counts and review history without database writes or email.
- Completed reports are stored before any email attempt. The report ID is scoped to the user and date, with a separate ID for a local test email. The analysis ID stays separate. Retry starts by looking up the saved report. An atomic `PENDING` to `SENDING` transition prevents a replay from sending the same report again. Mail adapters receive the report ID as an idempotency key.
- Delivery becomes `SENT` on provider acceptance. Uncertain acceptance becomes `UNKNOWN` and a crash can leave `SENDING`. Both states require reconciliation before another send. Provider acceptance does not prove inbox delivery.
- MongoDB and email are not a single transaction. Manual reconciliation is necessary for ambiguous outcomes. There is no reconciliation UI. Oversized AI requests split at company boundaries, sharing the same saved role counters. A single oversized company fails the user entry without a scheduled retry.

## Scheduled batches and watchlist access

The Worker authenticates with `CRON_SECRET`. The backend saves the batch's ordered user IDs, loads each current watchlist before its turn, and records the outcome before it starts another user. Transient failures and elapsed run windows leave users pending for recovery. An unconfirmed send is a terminal failure for that batch entry. The cron status reports aggregate counts. The database retains individual outcomes with the batch for three days. A list or enrollment change does not add a user to a batch whose membership is already saved.

Pipeline lease contention is checked before counting admission. A race that returns `RUN_BUSY` before any actual pipeline work refunds that execution and pauses the batch rather than consuming the daily allowance for each wait. Other attempted work retains the ordinary execution count.

Account IDs preserve MongoDB types: ObjectIds use their hex text; legacy hexadecimal strings and strings beginning with `string:` receive an escaped `string:` prefix. Session version 3 rejects old untyped sessions, requiring a new sign-in. Batch keys use `daily-users:v2`; old v1 membership is rebuilt on cutover instead of resolving an ambiguous ID to another account. Normal completed report IDs remain stable, so delivery deduplication still applies.

The browser and API share an origin. Google verifies Gmail ownership. MongoDB stores hashed 24-hour session tokens. The edit API derives the user ID from that session. The owner uses the same web interface to edit their list. The report CLI reads the owner account selected by `OWNER_USER_ID`, defaulting to an existing `owner` record. Concurrent stock edits compare the saved array so an overlapping edit cannot overwrite a different change.

The production CLI and scheduler call `run(user, { emailEnabled: true })`. GMAIL_REFRESH_TOKEN enables optional Gmail API delivery. Without it, regular runs store reports only. Before claiming delivery it reloads the current email for the same user ID and confirms the watchlist is still active and nonempty. Reports and batch records store the user ID. The dry-run skips delivery and uses in-memory state.

Ticker-first lookup avoids fuzzy-name collisions, with one name fallback only for an explicit lookup miss. ETF identity normalizes the ETF abbreviation and full phrase; conflicting exchange identifiers still reject the response. ETFs without a provider symbol retain only a verified exchange-specific quote, not invented historical returns. Their operating-company financial health is `NOT_APPLICABLE`.

BSE listings may use a verified BSE snapshot quote. The report leaves returns empty because the history endpoint uses the NSE symbol. Dates in provider price, financial and corporate-action evidence must be valid calendar dates.

Relevant multi-company articles are retained, marked with other company IDs, and summarized only for the intended company. Freshness, identity, source and claim checks remain enforced. Review cannot replace absent evidence or prove provider data is correct.
