'use strict';
/**
 * Daily Stock Intelligence Pipeline
 */

require('dotenv').config();
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');

const { buildStockUniverse } = require('./src/watchlist');
const { fetchMacroMarkets, fetchMacroNews } = require('./src/macro');
const { processStock } = require('./src/stock');
const { buildGeminiPrompt, generateReport, renderHtml } = require('./src/llm');
const { sendReport } = require('./src/email');
const { saveDailyDataToMongo } = require('./src/mongo');
const { loadConfig } = require('./src/config');
const { closeClient } = require('./src/mongoClient');

// ──────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────
function fmtDate(d = new Date()) {
  return d.toLocaleDateString('en-IN', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
    timeZone: process.env.TIMEZONE || 'Asia/Kolkata',
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ──────────────────────────────────────────────
// Error Handling Dispatch
// ──────────────────────────────────────────────
async function sendErrorEmail(error, phase) {
  const isDryRun = process.argv.includes('--dry-run');
  if (isDryRun) {
    console.log(`  ⚠ Dry-run mode: Skipping failure email dispatch for error in phase [${phase}].`);
    return;
  }

  const reportDate = fmtDate();
  const errorHtml = `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><title>Pipeline Failure</title></head>
<body style="font-family:sans-serif;background:#0f172a;color:#f1f5f9;padding:20px;">
  <div style="max-width:640px;margin:0 auto;background:#1e293b;padding:24px;border-radius:12px;border-top:6px solid #ef4444;">
    <h1 style="color:#f87171;margin-top:0;">⚠️ Pipeline Execution Failure</h1>
    <p style="color:#94a3b8;">${reportDate} · Phase: <strong>${phase}</strong></p>
    <div style="background:#0f172a;padding:12px;border-radius:6px;font-family:monospace;color:#fca5a5;white-space:pre-wrap;">${error.message || error}</div>
  </div>
</body>
</html>`;

  try {
    await sendReport(errorHtml, `${reportDate} [FAILURE ALERT]`);
    console.log('  ✓ Failure alert email sent successfully');
  } catch (emailErr) {
    console.error('  ✗ Failed to send failure alert email:', emailErr.message);
  }
}

// ──────────────────────────────────────────────
// Core Pipeline
// ──────────────────────────────────────────────
async function run() {
  let currentPhase = 'Initialization';
  try {
    console.log('\n' + '═'.repeat(60));
    console.log(' Daily Stock Intelligence — ' + new Date().toISOString());
    console.log('═'.repeat(60));

    // ── 0. Load runtime config from MongoDB ──────────────────
    currentPhase = 'Loading Config';
    console.log('\n[Phase 0] Loading runtime config…');
    await loadConfig();

    // ── 1. Read MongoDB → build stock universe ────────────────
    currentPhase = 'Building Stock Universe';
    console.log('\n[Phase 1] Building stock universe…');
    const stockUniverse = await buildStockUniverse();

    // ── 2. Macro context (parallel) ───────────────────────────
    currentPhase = 'Fetching Macro Context';
    console.log('\n[Phase 2] Fetching macro context…');
    const [macroMarketsResult, macroNewsResult] = await Promise.all([
      fetchMacroMarkets(),
      fetchMacroNews(),
    ]);
    const { macro_markets_text } = macroMarketsResult;
    const { macro_news_text } = macroNewsResult;
    console.log('  → macro_status:', macroMarketsResult.macro_status);

    // ── 3. Per-stock loop (Fault-Tolerant & Deduplicated) ───────
    currentPhase = 'Processing Stocks';
    console.log('\n[Phase 3] Processing stock universe (Stage 1-4)…');
    const processedStocks = [];
    const globalSeenArticles = new Set();

    if (stockUniverse.length > 0) {
      for (let i = 0; i < stockUniverse.length; i++) {
        const stockConfig = stockUniverse[i];
        try {
          const stockModel = await processStock(stockConfig, globalSeenArticles);
          processedStocks.push(stockModel);
        } catch (err) {
          console.error(`  ✗ Error processing ${stockConfig.stock}:`, err.message);
          processedStocks.push({
            stock: stockConfig.stock,
            ticker: stockConfig.stock,
            sector: stockConfig.sector_summary || null,
            exposures: stockConfig.exposures || [],
            price: { current_price: null, prev_close: null, status: 'failed' },
            fundamentals: {},
            news: [],
            metrics: { pct_change_1d: null, pct_change_5d: null, avg_sentiment: 0 },
            quality_gate: { status: 'DEGRADED', warnings: [`Fatal error: ${err.message}`] }
          });
        }

        if (i < stockUniverse.length - 1) await sleep(1000);
      }
    }

    // ── 4. Build LLM prompt ──────────────────────────────────
    currentPhase = 'Building LLM Prompt';
    console.log('\n[Phase 4] Building LLM prompt with data-quality gates…');
    const { prompt, _degraded } = buildGeminiPrompt({
      stocks: processedStocks,
      macroMarketsText: macro_markets_text,
      macroNewsText: macro_news_text,
      stocksConfig: stockUniverse,
    });
    console.log(`  → ${_degraded ? 'DEGRADED mode' : 'Normal mode'}, prompt length: ${prompt.length} chars`);

    // ── 5. Call LLM ──────────────────────────────────────────
    currentPhase = 'Generating LLM Report';
    console.log('\n[Phase 5] Generating report via LLM…');
    let reportText;
    try {
      reportText = await generateReport(prompt);
      console.log(`  → Report generated (${reportText.length} chars)`);
    } catch (err) {
      console.error('  ✗ LLM failed:', err.message);
      reportText = `# Report Generation Failed\n\nLLM API error: ${err.message}\n\n${macro_markets_text}\n\n${macro_news_text}`;
    }

    // ── 6. Render HTML & Archive ──────────────────────────────
    currentPhase = 'Rendering HTML & Archiving';
    const reportDate = fmtDate();
    const html = renderHtml(reportText, reportDate);
    const runDateStr = new Date().toISOString().split('T')[0];

    // Local report archive
    let reportFilename = `report_${runDateStr}.html`;
    try {
      const reportsDir = path.resolve('./reports');
      fs.mkdirSync(reportsDir, { recursive: true });

      fs.writeFileSync(path.join(reportsDir, reportFilename), html, 'utf8');
      fs.writeFileSync(path.join(reportsDir, `report_${runDateStr}.json`), JSON.stringify({
        date: runDateStr,
        tickers: stockUniverse.map(s => s.stock),
        degraded: _degraded || false,
        report: reportText,
        stocks: processedStocks,
      }, null, 2), 'utf8');
      console.log(`  ✓ Saved local report snapshot to: ./reports/${reportFilename}`);
    } catch (err) {
      console.error('  ✗ Failed to save local report files:', err.message);
    }

    // Remote persistent store: MongoDB Atlas
    try {
      await saveDailyDataToMongo({
        runDate: runDateStr,
        stocks: processedStocks,
        reportText,
        macro: {
          markets: macro_markets_text,
          news: macro_news_text,
        },
        tickers: stockUniverse.map(s => s.stock),
      });
    } catch (mongoErr) {
      console.error('  ✗ Failed to save to MongoDB:', mongoErr.message);
    }

    // ── 7. Email Dispatch ─────────────────────────────────────
    currentPhase = 'Sending Email Dispatch';
    console.log('\n[Phase 6] Sending email…');
    const isDryRun = process.argv.includes('--dry-run');
    if (isDryRun) {
      console.log(`  ⚠ Dry-run mode: Skipping email dispatch. View report at: ./reports/${reportFilename}`);
    } else {
      try {
        await sendReport(html, reportDate);
        console.log('  ✓ Email sent successfully');
      } catch (err) {
        console.error('  ✗ Email failed:', err.message);
      }
    }

    console.log('\n' + '─'.repeat(60));
    console.log(' Run complete at ' + new Date().toISOString());
    console.log('─'.repeat(60) + '\n');
  } catch (fatalError) {
    console.error(`\n[FATAL EXCEPTION] Pipeline failed during phase: [${currentPhase}]`);
    console.error(fatalError);
    await sendErrorEmail(fatalError, currentPhase);
    throw fatalError;
  } finally {
    await closeClient();
  }
}

// ──────────────────────────────────────────────
// Entry — run now or via cron
// ──────────────────────────────────────────────
if (process.argv.includes('--now') || process.argv.includes('--dry-run')) {
  run().catch(err => {
    console.error('Fatal error:', err);
    process.exit(1);
  });
} else {
  const schedule = process.env.CRON_SCHEDULE || '30 1 * * 1-5'; // Mon–Fri 7:00 AM IST
  const timezone = process.env.TIMEZONE || 'Asia/Kolkata';

  console.log(`Stock Intelligence scheduler starting…`);
  console.log(`  Schedule : ${schedule}`);
  console.log(`  Timezone : ${timezone}`);
  console.log(`  Run now  : node index.js --now`);

  cron.schedule(schedule, () => {
    run().catch(err => console.error('Run error:', err));
  }, { timezone });
}
