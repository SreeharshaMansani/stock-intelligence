# Report pipeline architecture

```mermaid
flowchart TD
  A[MongoDB stocks_config: active companies] --> L[Validate settings and acquire run locks]
  L --> S{Saved pending run?}
  S -->|Yes| D
  S -->|No| B[IndianAPI with cached responses]
  B <--> CA[MongoDB: snapshots 60 min, ratios 7 days]
  B --> C[Clean identity, dates, numbers and sources]
  C --> D[Existing daily and five-session changes; financial observations]
  D --> CP[Save evidence snapshot and resume AI checkpoint]
  CP --> AC{Identical approved analysis?}
  AC -->|Yes| I
  AC -->|No| R{Validated draft saved?}
  R -->|Yes| G
  R -->|No| E[Required detailed LLM explanation: one watchlist batch]
  E --> F[Strict JSON and evidence validation]
  F -->|Pass| G[Independent LLM reviewer: JSON verdict]
  F -->|Fail| H{Correction budget remains?}
  G -->|Reject| H
  H -->|Yes: maximum 1 correction| E
  H -->|No| X[Save rejection; no approved report or email]
  E -->|Provider failure or attempt cap| P[AI_PENDING: resume saved stage on rerun]
  G -->|Provider failure or invalid verdict| P
  P --> CP
  G -->|Approve| I[Render HTML in application code]
  I --> K[Store approved report and pending delivery in MongoDB]
  K --> J[Atomically claim delivery and send when configured]
  J --> O[SENT or UNKNOWN; never automatically resend SENDING or UNKNOWN]
```

## Stage contracts

| Stage | Module | Output / responsibility |
| --- | --- | --- |
| Input | `watchlist.js` | Read and validate active company IDs and lookup names from MongoDB `stocks_config` |
| Acquisition | `indianApi.js`, `stock.js` | Identity-checked cached responses; company-specific prices, dated facts, news, events and diagnostics |
| State and request limits | `runtimeState.js`, `requestBudget.js`, `runLock.js` | Expiring cache/checkpoints, local/database locks, durable provider cooldowns, pacing, bounded retries and per-run attempt ceilings |
| Cleaning and insights | `reportInsights.js` | Finite prices; deduplicated own-company evidence; price momentum and comparable annual financial observations |
| Generation | `llm.js`, `evidenceReview.js` | Compact evidence payload without discarding facts, then detailed JSON claims citing original evidence |
| Validation and review | `reviewLoop.js` | Structural/evidence checks followed by a separate semantic review request |
| Presentation | `reportHtml.js` | Escaped HTML from approved data, including a deterministic price-session/quote-timestamp notice |
| Email | `email.js`, `reportDelivery.js` | Resend transport for production CLI/scheduled runs; `index.js` validates settings before collection |
| Storage | `mongo.js` | Idempotent approved-report write before email, atomic delivery claim and persistent outcome |

## Terms and JSON boundaries

Use two labels: **Price Momentum** and **Financial Health**. They may be displayed together but must not be merged into a single score.

Price Momentum is `STRENGTHENING` when daily and five-session changes are positive, `WEAKENING` when both are negative, `MIXED` otherwise, and `UNAVAILABLE` if required prices are absent. This is a limited price-direction rule, not a forecast.

Financial Health remains `NOT_ASSESSED`. The future vocabulary can be Healthy / Mixed / Weak / Insufficient Data once sector-appropriate criteria, required coverage, freshness, and ETF applicability are defined. Until then, the LLM may summarize cited financial observations but cannot manufacture a health rating.

Generator JSON has exactly `companies`, containing `company_id`, `review`, `news`, `catalysts`, and `watch_out_for`. Each section contains `{ text, evidence }` claims. Computed insights remain in the evidence envelope and stored stock objects; they are not arbitrary LLM-generated ratings. Code displays missing sections as unavailable or none verified.

Reviewer JSON has exactly `approved` and `issues`. Each issue has `company_id`, `field`, and `reason`. Approval requires an empty issues array. A separate request receives the same evidence and candidate draft. The reviewer shares the configured model by default; optional `REVIEW_LLM_*` settings or an injected `reviewLLM` function can choose another reviewer. Detailed explanations remain a required stage.

## Retry and failure rules

- Normally one generation and one review for the whole watchlist. Maximum **four total LLM attempts per run**, including transport retries, and **one content correction** per evidence snapshot.
- Invalid drafts consume the same budget. Reviewer feedback goes to the generator; every new draft is checked again.
- Successful stages are checkpointed. Provider failure, exhausted request budget or a malformed reviewer verdict leaves `AI_PENDING`; a same-day rerun resumes the saved evidence and draft. It does not send an incomplete report.
- Transient failures permit one bounded retry per request, within the shared attempt cap. Authentication/quota errors and repeated transient failures stop further requests. Long LLM rate-limit cooldowns are saved for later runs.
- Provider cooldowns are stored independently of the report key, so new reports/model choices using the same configured endpoints and credentials cannot bypass them. Cached responses and approved analyses do not consume provider requests. Quota windows follow `Retry-After`; authentication failures and exhausted transient retries use a 60-second cooldown.
- Approved analysis is reused only for identical evidence, prompt, date and model settings. Exhausted content corrections are saved as `REJECTED` to avoid paying again for the same rejected input.
- Missing information may remain empty, producing a clearly marked partial report after review. Unsupported claims block approval.
- If every company lacks usable evidence, save `DATA_PENDING` and skip the LLM entirely. The next run recollects data instead of explaining an empty snapshot.
- Rejected reports cannot reach HTML, email, or the approved-report collection. Exhaustion errors carry attempt history for the caller.
- MongoDB must be available before production provider calls. Cache/checkpoint writes fail closed. `pipeline_state` has a TTL index; reads explicitly exclude expired records. Snapshots last 60 minutes, ratios seven calendar days, checkpoints 48 hours. Report dates partition run identity.
- Dry-run reads the MongoDB watchlist, uses isolated in-memory caches/checkpoints, and returns approved JSON, HTML, call counts and review history without database writes or email.
- Approved reports are stored before any email attempt. Stable report IDs and an atomic `PENDING` to `SENDING` transition prevent a replay from sending the same report again. Mail adapters receive the report ID as an idempotency key.
- Delivery becomes `SENT` only on provider acceptance. Uncertain acceptance becomes `UNKNOWN`; a crash can leave `SENDING`. Neither is automatically resent. Same-day `DELIVERY_PENDING` runs retain their approved evidence while awaiting delivery reconciliation. Provider acceptance does not prove inbox delivery.
- MongoDB and email are not a single transaction. Provider-side idempotency and manual reconciliation are still necessary for ambiguous outcomes. No reconciliation UI or automatic batch splitting is included.

## Delivery configuration

Production CLI and scheduled runs call `run({ emailEnabled: true })`, which validates Resend settings before reading the watchlist or calling providers. Configure `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, and `REPORT_TO` in the environment or MongoDB `app_config` collection. Direct `run()` calls leave delivery disabled by default; an optional `sendEmail` adapter can return `{ status: 'SENT', messageId }`. Dry-runs skip mail configuration and delivery.

Ticker-first lookup avoids fuzzy-name collisions, with one name fallback only for an explicit lookup miss. ETF identity normalizes the ETF abbreviation and full phrase; conflicting exchange identifiers still reject the response. ETFs without a provider symbol retain only a verified exchange-specific quote, not invented historical returns. Their operating-company financial health is `NOT_APPLICABLE`.

Relevant multi-company articles are retained, marked with other company IDs, and summarized only for the intended company. Freshness, identity, source and claim checks remain enforced. Review cannot replace absent evidence or prove provider data is correct.
