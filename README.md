# 📊 Daily Stock Intelligence

An autonomous, 4-stage market research bot that runs every weekday morning, gathers live prices, technical data, 15-point fundamentals, Google News RSS, and Screener.in data for your watchlist, synthesizes it with an LLM via strict data-quality gates, and delivers an email report to your inbox at 7:00 AM IST.

---

## 4-Stage Pipeline Architecture

```
[ Stage 1: Raw Collection ]
  │  • Yahoo Finance (v8 chart & quoteSummary in one consolidated call)
  │  • Google News RSS (48h filtering + global deduplication)
  │  • Screener.in (Promoter holding % & pledge %)
  ▼
[ Stage 2: Normalization ]
  │  • Explicit 'null' handling (replacing misleading 0 values)
  │  • Strict schema validation & cross-stock article deduplication
  ▼
[ Stage 3: Deterministic Math ]
  │  • 1D & 5D returns calculation, distance from 52W high
  │  • Sentiment scoring (-1.0 to +1.0) & cash-flow ratios (OCF / Net Income)
  ▼
[ Stage 4: LLM Data Quality Gate & Synthesis ]
  │  • Quality status check: PASS, PARTIAL, or DEGRADED
  │  • Generates concise decision signals: BUY, HOLD, WAIT, SELL
  ▼
[ Output & Storage ]
  • Email Delivery via Resend API (Responsive Fintech Brief)
  • Remote Persistent Archival in MongoDB Atlas (daily_reports)
  • Local HTML/JSON snapshots in reports/
```

---

## System Architecture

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
  • stock_intelligence_data             • Yahoo Finance (Prices & 15-pt Fundamentals)
    - stocks_config (Watchlist)         • Google News RSS (Macro & Stock News)
    - exposures (Tracked themes)        • Screener.in (Promoter & Pledge %)
    - app_config (Runtime settings)     • Tavily Search (Optional factor search)
  • stock_intelligence_reports
    - daily_reports (Run logs & JSON)
       │                                      │
       └───────────────┬──────────────────────┘
                       │
                       ▼
            ┌─────────────────────┐
            │      LLM Engine     │  Synthesizes macro tape, fundamentals,
            │ (Gemini / OpenAI)   │  technicals, & news into actionable signals
            └──────────┬──────────┘
                       │
                       ▼
            ┌─────────────────────┐
            │   Output & Delivery │  - Email Dispatch (Resend API)
            │                     │  - Local HTML/JSON archive (reports/)
            │                     │  - Remote MongoDB Atlas Archival
            └─────────────────────┘
```

---

## Tech Stack

| Layer | Service / Technology | Purpose |
|---|---|---|
| **Runtime** | Node.js (ES6+) | Core 4-stage pipeline execution |
| **Hosting** | Render / VPS / Docker / Local | Webhook server & CLI bot |
| **Scheduler** | Cloudflare Workers | 7:00 AM IST daily wake-up ping |
| **Database** | MongoDB Atlas (Dual-DB Layout) | Watchlist (`_data`) and historical reports (`_reports`) |
| **Admin UI** | Vanilla HTML / CSS / JS | Dark-mode admin dashboard (`/`) |
| **Market Data** | Yahoo Finance (v8 chart & quoteSummary) | Real-time prices & 15 fundamental indicators |
| **Ownership** | Screener.in | Promoter holding % and pledge % |
| **Macro / News** | Google News RSS & Yahoo Finance | 48h headline filtering & sentiment scoring |
| **AI Intelligence** | Gemini / OpenAI / Groq | Multi-tier fallback decision analysis |
| **Email Delivery** | Resend REST API (HTTPS Port 443) | Mobile-responsive HTML market brief |
| **Web Interface** | GitHub Pages (`index.html`) | Interactive architecture showcase |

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
CRON_SCHEDULE=30 1 * * 1-5
TIMEZONE=Asia/Kolkata
ADMIN_TOKEN=your-secret-admin-token

# Email Dispatch
RESEND_API_KEY=re_your_resend_api_key
REPORT_TO=you@example.com
```

### 3. Seed MongoDB Initial Watchlist

Populate default stocks, exposure themes, and configuration:

```bash
npm run seed
```

### 4. Run the Pipeline

```bash
# Dry run (fetches data, tests LLM, saves local HTML report, skips email dispatch)
npm run dry-run

# Run now (full run with email dispatch)
npm run run-now

# Start Web Admin Dashboard & Cron Server
npm run dashboard
```

---

## Decision Signals

| Action | Meaning |
|---|---|
| **BUY** | Sound fundamentals/improving trajectory, constructive price action, and positive company outlook. |
| **HOLD** | Solid position, but consolidating or extended near 52w high — maintain existing position. |
| **WAIT** | Mixed signals, missing core data, or near-term headwinds. |
| **SELL** | Deteriorating fundamentals, excessive debt/pledge, steep earnings drop, or negative trend breakdown. |

---

## Disclaimer

This bot is a personal market research assistant and data synthesis tool. It does not provide regulated financial advice.
