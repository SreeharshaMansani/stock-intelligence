# 📊 Daily Stock Intelligence

A daily report on your existing holdings, using the latest trading session and the previous five sessions of price and volume data. Stock cards show full names, tickers, trading observations, and observed range levels. A separate market summary retains macro quotes and news. The pipeline generates an HTML email and saves local and MongoDB archives. Weekday morning runs can be scheduled for 7:00 AM IST; delivery follows processing.

---

## 4-Stage Pipeline Architecture

```
[ Stage 1: Raw Collection ]
  │  • Yahoo Finance daily chart bars for each holding
  │  • Separate macro quotes and Google News RSS macro headlines
  ▼
[ Stage 2: Normalization ]
  │  • Missing numeric values remain null; valid zeros are preserved
  │  • Timestamp-aligned latest session plus five previous sessions
  ▼
[ Stage 3: Deterministic Math ]
  │  • Daily & five-session changes, timestamp-aligned OHLCV bars
  │  • Prior-five range levels and average volume for the stock report
  ▼
[ Stage 4: Data Quality Assessment ]
  │  • Quality status check: PASS, PARTIAL, or DEGRADED
  │  • Attach warnings for unavailable inputs
  ▼
[ LLM Synthesis ]
  │  • Trading-only stock observations; separate macro summary
  │  • Describes recent trading: STRENGTHENING, WEAKENING, MIXED, UNAVAILABLE
  ▼
[ Output & Storage ]
  • Email Delivery via Resend API (Responsive Fintech Brief)
  • Remote Persistent Archival in MongoDB Atlas (daily_reports)
  • Local HTML/JSON snapshots in reports/
```

Stock collection fetches daily trading bars only. Yahoo's one-month response supplies enough sessions around weekends and holidays; only the latest six timestamp-aligned bars are retained. Macro news continues to use a separate two-day query and the first 12 items.

Collector quality checks measure trading-data availability: PASS requires a price, daily and five-session changes, session and prior-five ranges, and a volume comparison. Missing fields produce PARTIAL with specific warnings; an unexpected processing exception produces DEGRADED. These checks do not validate source accuracy or enforce the LLM's output format.

---

## System Architecture

```
  ┌─────────────────────────┐
  │   Cloudflare Worker     │  Target triggers: 7:00, 7:10, 7:20 AM IST (Mon–Fri)
  └────────────┬────────────┘
               │ GET /api/cron-trigger (wakes container)
               ▼
  ┌─────────────────────────┐
  │ Render Web Service      │  Runs dashboard-server.js & Admin UI
  │ (or Local / Docker / VM)│  Spawns: node index.js --now
  └────────────┬────────────┘
               │
       ┌───────┴──────────────────────────────┐
       │                                      │
       ▼                                      ▼
  🍃 MongoDB Atlas                      🌐 Market Data & News
  • stock_intelligence_data             • Yahoo Finance (Daily bars & macro quotes)
    - stocks_config (Holdings)          • Google News RSS (Macro news)
    - app_config (Runtime settings)
  • stock_intelligence_reports
    - daily_reports (Report archives)
       │                                      │
       └───────────────┬──────────────────────┘
                       │
                       ▼
            ┌─────────────────────┐
            │      LLM Engine     │  Describes recent stock trading;
            │ (Gemini / OpenAI)   │  summarizes macro context separately
            └──────────┬──────────┘
                       │
                       ▼
            ┌─────────────────────┐
            │   Output & Delivery │  - Email Dispatch (Resend API)
            │                     │  - Local HTML/JSON archive (reports/)
            │                     │  - Remote MongoDB Atlas Archival
            └─────────────────────┘
```

Configure the actual trigger schedules in Cloudflare. The server acknowledges the trigger before the child process finishes, so a successful trigger response does not confirm report delivery.

The report pipeline does not read exposure terms. The admin dashboard retains its existing exposure-management tools for compatibility with the separate project that maintains those records.

---

## Tech Stack

| Layer | Service / Technology | Purpose |
|---|---|---|
| **Runtime** | Node.js (ES6+) | Core 4-stage pipeline execution |
| **Hosting** | Render / VPS / Docker / Local | Webhook server & CLI bot |
| **Scheduler** | Cloudflare Worker / node-cron | External triggers or a local scheduled process |
| **Database** | MongoDB Atlas (Dual-DB Layout) | Watchlist (`_data`) and historical reports (`_reports`) |
| **Admin UI** | Vanilla HTML / CSS / JS | `public/dashboard.html`, served at `/` by the Node.js server |
| **Market Data** | Yahoo Finance (v8 chart) | Daily price and volume bars; availability varies |
| **Macro / News** | Google News RSS & Yahoo Finance | Macro quotes and recent macro headlines |
| **AI Intelligence** | Gemini / OpenAI / Groq | Trading observations and macro summaries with provider fallbacks |
| **Email Delivery** | Resend REST API (HTTPS Port 443) | Mobile-responsive HTML market brief |
| **Project Website** | GitHub Pages (`index.html`) | Static project overview; no backend connection required |

---

## Setup Guide

### 1. Clone and install

```bash
git clone https://github.com/SreeharshaMansani/stock-intelligence.git
cd stock-intelligence
npm install
```

### 2. Configure bootstrap environment variables

Create a `.env` file in the project root:

```env
# MongoDB Connection (Required)
MONGODB_URI=mongodb+srv://<user>:<password>@cluster0.mongodb.net/
MONGODB_DATA_DB_NAME=stock_intelligence_data
MONGODB_REPORTS_DB_NAME=stock_intelligence_reports

# Server & Schedule
PORT=3000
CRON_SCHEDULE=0 7 * * 1-5
TIMEZONE=Asia/Kolkata
ADMIN_TOKEN=your-secret-admin-token

# Email Dispatch
RESEND_API_KEY=re_your_resend_api_key
RESEND_FROM_EMAIL=Stock Intelligence Bot <reports@your-domain.example>
REPORT_TO=you@example.com
```

Replace the example connection string, token, and sender with your configured values. Configure LLM settings separately in MongoDB as described below.

The schedule above starts the local pipeline at 7:00 AM IST on weekdays. Set it explicitly: the current code and `.env.example` default to `30 1 * * 1-5`, which means 1:30 AM with `Asia/Kolkata`.

### 3. Import your Excel watchlist

Copy [templates/watchlist-template.xlsx](templates/watchlist-template.xlsx) to `data/watchlist.xlsx`, fill in the **Stocks** sheet, and save it. The template is blank so no sample stocks are accidentally imported. Then run:

```bash
# Validate and preview without connecting to MongoDB
npm run seed -- --dry-run

# Import data/watchlist.xlsx into stocks_config
npm run seed

# Or provide one or more local Excel files
npm run seed -- "C:/watchlists/stocks.xlsx"
npm run seed -- "C:/watchlists/list-one.xlsx" "C:/watchlists/list-two.xlsx"
```

Only `.xlsx` files are supported. The importer reads the first worksheet, with column names in row 1; header names are case-insensitive. Other worksheets are ignored.

| Column | Value |
|---|---|
| `ticker` | Required. A ticker such as `TATASTEEL.NS`; trimmed and converted to uppercase. |
| `active` | Required for every stock. `TRUE` / `FALSE`; also accepts `YES` / `NO` or `1` / `0`. |
| `simple` | Optional company name; fallback for the full name displayed on report cards when the provider name is unavailable. |
| `query` | Optional saved field for compatibility; not used by the trading report. |
| `aliases` | Optional comma-separated saved aliases; not used by the trading report. |
| `sector_summary` | Optional saved sector description; not used by the trading report. |

Every run inserts new tickers and updates matching tickers. Set `active` to `FALSE` to deactivate a stock or `TRUE` to reactivate it. Stocks missing from Excel remain unchanged; no stocks are deleted. Changing a ticker creates a new stock, so deactivate the old ticker separately.

If an optional column is omitted, existing values for that field are preserved. If the column is present but a cell is blank, that field is cleared. New stocks receive empty defaults for omitted optional fields. Use plain cell values rather than formulas.

Invalid rows, unknown headers, empty workbooks, and duplicate tickers (including across files) stop the entire import before any database connection or write. The importer reports file/row errors and a count of inserted, updated, and unchanged stocks. Database failures during writing can leave earlier updates applied; fix the connection and rerun the import.

**Only `stocks_config` is updated.** Exposure terms, `app_config`, and report archives are untouched. Local Excel files under `data/` are ignored by Git.

### 4. Configure the report generator

For an existing installation, keep your current configuration. For a new installation, use the admin dashboard's configuration panel or MongoDB to add `LLM_API_KEY`, `LLM_BASE_URL`, and `LLM_MODEL` to `app_config` as `{ key, value }` documents. The base URL must support `/chat/completions` requests. Setting these only in `.env` does not configure the report generator. Email settings use MongoDB values with environment fallbacks.

Optional fallback tiers use `LLM_FALLBACK_1_MODEL` / `LLM_FALLBACK_2_MODEL`, with corresponding `_API_KEY` and `_BASE_URL` settings. Missing fallback credentials and URLs inherit the primary values. Restart a long-running local scheduler after changing runtime configuration; each hosted child-process run loads it afresh.

### 5. Run the Pipeline

```bash
# Run automated checks with mocked services; no real email or database writes
npm test

# Run now; calls data/LLM services and saves local + MongoDB archives, skips emails
npm run dry-run

# Run now (full run with email dispatch)
npm run run-now

# Test the complete pipeline, including a real email and a PASS/WARN/FAIL summary
npm run test-email

# Start the admin dashboard and HTTP trigger server
npm run dashboard

# Start the local cron scheduler (waits for the configured schedule)
npm start
```

`npm run dashboard` does not start the local cron scheduler. Use external triggers for the hosted server or `npm start` for local scheduling. The GitHub Actions workflows currently support manual wake-and-trigger requests.

`npm run test-email` tests the full live pipeline: load MongoDB configuration and active stocks, fetch market data/news, calculate metrics, generate a fresh LLM report, write local and MongoDB archives, and send a real email to the configured recipients with `[LOCAL TEST]` in the subject. It uses the same configuration as normal runs. No prior dry run or saved report is required.

The command prints PASS, WARN (data-quality limitations), or FAIL. Missing macro market data, stock-processing errors/missing prices, LLM failures, archive failures, or email API failures produce a nonzero exit code. Warnings alone do not. Fatal initialization errors stop the run with a nonzero exit code. A successful email request means Resend accepted it; verify final delivery in your inbox. The test uses the existing quality checks, so it does not guarantee that every source field or generated statement is correct.

The root `index.html` can be hosted on GitHub Pages without a build step. The admin dashboard and pipeline require a Node.js server and do not run on GitHub Pages.

The admin page is `public/dashboard.html`, served at `http://localhost:3000/` by `npm run dashboard`. The root `index.html` is the public project overview, not the admin page. Your filled holdings file lives at `data/watchlist.xlsx`; the blank reusable workbook remains in `templates/`. Generated reports belong in `reports/` and are ignored by Git.

---

## Trading Observations

The Excel Stocks sheet represents existing holdings. Stock sections use only the latest trading session and the previous five sessions of price and volume data. The five-session change compares the latest price with the close five sessions earlier. Company news, fundamentals, exposure themes, and older history are excluded from the stock prompt. The macro section remains unchanged.

| Observation | Meaning |
|---|---|
| **STRENGTHENING** | Both daily and five-session price changes are positive. |
| **WEAKENING** | Both daily and five-session price changes are negative. |
| **MIXED** | Price changes are flat or point in different directions. |
| **UNAVAILABLE** | Price or either period's change is missing; available context is still shown. |

Each card displays the full stock name beneath its ticker, using Yahoo’s long name first, then the Excel `simple` name, then the provider short name. If no name is available, the ticker remains visible. Each stock shows the session date, daily and five-session changes, session high/low, volume, and volume relative to the previous five sessions' average. In-progress volume is labelled partial. Price levels are the previous five sessions' observed high and low, not sell targets or guaranteed support/resistance. Missing observations remain unavailable rather than extending the window into older history. These observations do not measure personal profit or recommend how long to hold.

---

## Disclaimer

This bot is a personal market research assistant and data synthesis tool. It does not provide regulated financial advice.
