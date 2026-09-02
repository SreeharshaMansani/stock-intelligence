# 📊 Daily Stock Intelligence

A lightweight Node.js bot that runs every weekday morning, fetches live prices, technical data, 15-point fundamentals, Google News RSS, and Tavily real-time web search for your watchlist, synthesizes it with an LLM, and delivers an email report to your inbox.

---

## Architecture Overview

```
  ┌─────────────────────────┐
  │   Cloudflare Worker     │  Cron Trigger: 7:00, 7:10, 7:20 AM IST (Mon–Fri)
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
  - stocks_config (Watchlist)            - Yahoo Finance (Prices & 15-pt Fundamentals)
  - exposures (Tracked themes)           - Google News RSS (Macro & Stock News)
  - app_config (Runtime settings)        - Tavily Web Search (Real-time factor news)
  - daily_reports (Historical archives)  - Screener.in (Promoter holding & pledge %)
       │                                      │
       └───────────────┬──────────────────────┘
                       │
                       ▼
            ┌─────────────────────┐
            │      LLM Engine     │  Synthesizes macro tape, fundamentals,
            │   (OpenAI / Groq)   │  technicals, & news into actionable signals
            └──────────┬──────────┘
                       │
                       ▼
            ┌─────────────────────┐
            │   Output & Storage  │  - Email Dispatch (Resend API)
            │                     │  - Local HTML/JSON archive (reports/)
            │                     │  - SQLite Cache (data/) & MongoDB Storage
            └─────────────────────┘
```

---

## Tech Stack

| Layer | Service / Library | Purpose |
|---|---|---|
| **Runtime** | Node.js (ES6+) | Core pipeline execution |
| **Hosting** | Render / VPS / Docker / Local | Webhook server & CLI bot |
| **Scheduler** | Cloudflare Workers | 7:00 AM IST daily wake-up ping |
| **Database** | MongoDB Atlas | Watchlist, exposures, runtime config, and report archives |
| **Admin UI** | Vanilla HTML / CSS / JS | Dark-mode admin dashboard (`/`) |
| **Market Data** | Yahoo Finance (v8 chart & quoteSummary) | Real-time prices & 15 fundamental indicators |
| **Web Search** | Tavily Search API | Real-time news & exposure factor search |
| **Ownership** | Screener.in | Promoter holding % and pledge % |
| **Macro / News** | Google News RSS & Yahoo Finance | 48h headline filtering & sentiment scoring |
| **AI Intelligence** | OpenAI-compatible endpoint | Structured markdown decision analysis |
| **Email Delivery** | Resend REST API (HTTPS Port 443) | Mobile-responsive HTML market brief |
| **Storage** | SQLite (`better-sqlite3`) & MongoDB | Deduping, historical fallback & archival |

---

## Setup Guide

### 1. Clone and install

```bash
git clone https://github.com/YOUR_USERNAME/stock-intelligence.git
cd stock-intelligence
npm install
```

### 2. Configure bootstrap environment variables

Create a `.env` file in the project root:

```env
# MongoDB Connection (Required)
MONGODB_URI=mongodb+srv://<user>:<password>@cluster0.mongodb.net/
MONGODB_DB_NAME=stock_intelligence

# Server & Schedule
PORT=3000
CRON_SCHEDULE=30 1 * * 1-5
TIMEZONE=Asia/Kolkata
ADMIN_TOKEN=your-secret-admin-token

# Local Database
DB_PATH=./data/stock_reports.db

# Emergency Failure Alert (Used only if MongoDB is down)
RESEND_API_KEY=re_your_resend_api_key
REPORT_TO=you@example.com
```

### 3. Seed MongoDB Initial Data

```bash
npm run seed
```

This populates `stocks_config`, `exposures`, and `app_config` collections in MongoDB Atlas.

---

## Execution Commands

```bash
# 1. Immediate one-shot run (fetches data, generates report, sends email)
npm run run-now

# 2. Dry run (executes pipeline, generates local HTML report, skips email)
npm run dry-run

# 3. Scheduled background mode (uses built-in node-cron from .env)
npm start

# 4. HTTP API server + Admin Dashboard
npm run dashboard

# 5. Seed initial watchlist into MongoDB
npm run seed
```

---

## Admin Dashboard

When running `npm run dashboard`, open `http://localhost:3000/`:
- **Watchlist**: Add, view, and deactivate tracked stock tickers
- **Exposures**: Manage macro/thematic exposure terms per ticker
- **Runs**: View status and details of past pipeline executions
- **Config**: Update LLM models, API keys, and email recipients
- **Trigger**: Manually trigger the pipeline on demand

---

## Automation & Triggers

1. **Daily Automation (Cloudflare Worker)**:
   - Configured in Cloudflare Workers using [`cloudflare-worker/worker.js`](cloudflare-worker/worker.js).
   - Set with cron trigger `30 1 * * 1-5` (Mon–Fri at 7:00 AM IST).
   - Pings `GET https://your-render-app.onrender.com/api/cron-trigger` with auto-retries for cold starts.

2. **Manual Trigger (GitHub Actions)**:
   - Go to GitHub repository → **Actions** → **Manual Trigger — Stock Intelligence** → **Run workflow**.
   - Supports `force=true` to override daily idempotency locks.

---

## Pipeline Execution Phases

| Phase | Description |
|---|---|
| **Phase 0** | Loads runtime configuration from MongoDB `app_config` |
| **Phase 1** | Reads active stock universe & exposure terms from MongoDB |
| **Phase 2** | Fetches macro tape (Brent crude, Gold, USD/INR, Nifty, Sensex, US 10Y) & macro news |
| **Phase 3** | Per-stock loop: technical prices, 15-point fundamentals, news filtering, Tavily search, & sentiment |
| **Phase 4** | Reads recent historical rows from SQLite for momentum context |
| **Phase 5** | Constructs structured prompt with strict formatting and decision rules |
| **Phase 6** | Generates synthesized research report via LLM |
| **Phase 7** | Renders mobile-responsive HTML brief, archives to SQLite/MongoDB & dispatches email |
