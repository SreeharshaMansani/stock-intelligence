# 📊 Daily Stock Intelligence

A daily report on your existing holdings, using the latest trading session and the previous five sessions of price and volume data. Stock cards show full names, tickers, trading observations, and observed range levels. Each stock includes its own news context and relevance. A separate market summary uses market quotes only; macro news is not collected. The pipeline generates an HTML email and saves local and MongoDB archives. Weekday morning runs can be scheduled for 7:00 AM IST; delivery follows processing.

---

## 4-Stage Pipeline Architecture

```
[ Stage 1: Raw Collection ]
  │  • Yahoo Finance daily chart bars for each holding
  │  • Per-stock company headlines plus separate market quotes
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
  │  • Trading observations and company-specific news inside each stock card
  │  • Describes recent trading: STRENGTHENING, WEAKENING, MIXED, UNAVAILABLE
  ▼
[ Output & Storage ]
  • Email Delivery via Resend API (Responsive Fintech Brief)
  • Remote Persistent Archival in MongoDB Atlas (daily_reports)
  • Local HTML/JSON snapshots in reports/
```

Stock collection fetches daily trading bars and a two-day company-news feed for each holding (up to eight distinct headlines). Yahoo's one-month response supplies enough sessions around weekends and holidays; only the latest six timestamp-aligned bars are retained. Every stock card includes its own news context: relevant developments, source, date, and likely business relevance. News coverage varies with the evidence, while the observation label stays based on price changes. Collection failures and empty searches are reported distinctly. Full articles are not fetched. Macro news is not collected or passed to the model.

Collector quality checks measure trading-data availability: PASS requires a price, daily and five-session changes, session and prior-five ranges, and a volume comparison. Missing fields produce PARTIAL with specific warnings; an unexpected processing exception produces DEGRADED. These checks do not validate source accuracy or enforce the LLM's output format.

---

## System Architecture

```
  ┌─────────────────────────┐
  │ Local scheduler or UI   │  npm start or npm run dashboard
  └────────────┬────────────┘
               │
               │
       ┌───────┴──────────────────────────────┐
       │                                      │
       ▼                                      ▼
  🍃 MongoDB Atlas                      🌐 Company & Market Data
  • stock_intelligence_data             • Yahoo Finance (Daily bars & macro quotes)
    - stocks_config (Holdings)          • Google News RSS (Per-stock company news)
    - app_config (Runtime settings)
  • stock_intelligence_reports
    - daily_reports (Report archives)
       │                                      │
       └───────────────┬──────────────────────┘
                       │
                       ▼
            ┌─────────────────────┐
            │      LLM Engine     │  Describes recent stock trading;
            │ (Gemini / OpenAI)   │  explains news within each stock card
            └──────────┬──────────┘
                       │
                       ▼
            ┌─────────────────────┐
            │   Output & Delivery │  - Email Dispatch (Resend API)
            │                     │  - Local HTML/JSON archive (reports/)
            │                     │  - Remote MongoDB Atlas Archival
            └─────────────────────┘
```

The dashboard listens only on `127.0.0.1`. Its manual trigger starts the pipeline locally and acknowledges the request before the child process finishes.

---

## Tech Stack

| Layer | Service / Technology | Purpose |
|---|---|---|
| **Runtime** | Node.js (ES6+) | Core 4-stage pipeline execution |
| **Runtime location** | Local computer | Dashboard, scheduler, and pipeline |
| **Scheduler** | node-cron | Local scheduled runs |
| **Database** | MongoDB Atlas (Dual-DB Layout) | Watchlist (`_data`) and historical reports (`_reports`) |
| **Admin UI** | Vanilla HTML / CSS / JS | `public/dashboard.html`, served at `/` by the Node.js server |
| **Market Data** | Yahoo Finance (v8 chart) | Daily price and volume bars; availability varies |
| **Market / News** | Google News RSS & Yahoo Finance | Market quotes and per-stock company headlines |
| **AI Intelligence** | Gemini / OpenAI / Groq | Trading observations and per-stock news context with provider fallbacks |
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
| `query` | Optional company-news search phrase. Use the company name and distinguishing terms when the name is ambiguous. |
| `aliases` | Optional comma-separated company names or abbreviations used as fallback news-search terms. |
| `sector_summary` | Optional saved sector description; not used by the trading report. |

Every run inserts new tickers and updates matching tickers. Set `active` to `FALSE` to deactivate a stock or `TRUE` to reactivate it. Stocks missing from Excel remain unchanged; no stocks are deleted. Changing a ticker creates a new stock, so deactivate the old ticker separately.

If an optional column is omitted, existing values for that field are preserved. If the column is present but a cell is blank, that field is cleared. New stocks receive empty defaults for omitted optional fields. Use plain cell values rather than formulas.

Invalid rows, unknown headers, empty workbooks, and duplicate tickers (including across files) stop the entire import before any database connection or write. The importer reports file/row errors and a count of inserted, updated, and unchanged stocks. Database failures during writing can leave earlier updates applied; fix the connection and rerun the import.

**Only `stocks_config` is updated.** Runtime settings and report archives are untouched. Local Excel files under `data/` are ignored by Git.

### 4. Configure the report generator

For an existing installation, keep your current configuration. For a new installation, use the admin dashboard's configuration panel or MongoDB to add `LLM_API_KEY`, `LLM_BASE_URL`, and `LLM_MODEL` to `app_config` as `{ key, value }` documents. The base URL must support `/chat/completions` requests. Setting these only in `.env` does not configure the report generator. Email settings use MongoDB values with environment fallbacks.

Optional fallback tiers use `LLM_FALLBACK_1_MODEL` / `LLM_FALLBACK_2_MODEL`, with corresponding `_API_KEY` and `_BASE_URL` settings. Missing fallback credentials and URLs inherit the primary values. Restart a long-running local scheduler after changing runtime configuration.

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

`npm run dashboard` starts the localhost dashboard and manual trigger server. It does not start the local cron scheduler; use `npm start` for local scheduling. The manual trigger uses a same-origin POST request to reduce unwanted browser-triggered LLM usage.

`npm run test-email` tests the full live pipeline: load MongoDB configuration and active stocks, fetch market data/news, calculate metrics, generate a fresh LLM report, write local and MongoDB archives, and send a real email to the configured recipients with `[LOCAL TEST]` in the subject. It uses the same configuration as normal runs. No prior dry run or saved report is required.

The command prints PASS, WARN (data-quality limitations), or FAIL. Missing macro market data, stock-processing errors/missing prices, LLM failures, archive failures, or email API failures produce a nonzero exit code. Warnings alone do not. Fatal initialization errors stop the run with a nonzero exit code. A successful email request means Resend accepted it; verify final delivery in your inbox. The test uses the existing quality checks, so it does not guarantee that every source field or generated statement is correct.

The root `index.html` can be hosted on GitHub Pages without a build step. The admin dashboard and pipeline require a Node.js server and do not run on GitHub Pages.

The admin page is `public/dashboard.html`, served only on `127.0.0.1` at `http://localhost:3000/` by `npm run dashboard`. It has no login token because it is local-only and cannot be reached from other devices. The root `index.html` is the public project overview, not the admin page. Your filled holdings file lives at `data/watchlist.xlsx`; the blank reusable workbook remains in `templates/`. Generated reports belong in `reports/` and are ignored by Git.

---

## Trading Observations

The Excel Stocks sheet represents existing holdings. Each stock card combines the latest session and previous five sessions of trading data with its own company-news explanation. The five-session change compares the latest price with the close five sessions earlier. Company news adds context without changing the price-based observation label. Each card reports relevant developments and why they may matter, or the specific news availability state. There is no shared news section and no macro-news feed.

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
