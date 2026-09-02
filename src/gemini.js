'use strict';
/**
 * gemini.js
 * Replaces: "Build Gemini Prompt", "Gemini — Generate Report",
 *           "Prepare Report Vars" nodes.
 */

const axios = require('axios');
const path = require('path');
const fs = require('fs');
const { google } = require('googleapis');

async function callWithRetry(fn, retries = 3, delayMs = 2000) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const status = err.response?.status;
      const isTransient = !status || status === 429 || status >= 500;
      if (attempt === retries || !isTransient) {
        throw err;
      }
      console.warn(`[Gemini] Attempt ${attempt} failed with transient error: ${err.message}. Retrying in ${delayMs}ms...`);
      await new Promise(r => setTimeout(r, delayMs));
      delayMs *= 2;
    }
  }
}

/** Build the Gemini prompt from all collected data (exact port of the n8n Code node) */
function buildGeminiPrompt({ rows, macroMarketsText, macroNewsText, exposureMap, stocksConfig }) {
  const today = new Date().toISOString().split('T')[0];

  const sheetFailed = stocksConfig.length > 0 && stocksConfig[0]._system_status_sheet === 'failed';
  const noStocks = stocksConfig.length === 0 || stocksConfig[0].stock === 'NO_STOCKS';

  if (sheetFailed || noStocks) {
    return {
      prompt: `You are sending a system status email. Today the daily stock workflow could not retrieve the stock universe from Google Sheets, so no per-stock analysis is possible.these are the stocks that user own ,so give the following based on this 

Write a brief plain-text report (3-5 sentences) that:
1. States clearly that the stock universe could not be retrieved from Google Sheets today
2. Notes today's date: ${today}
3. Includes today's macro market state (if available below) as a courtesy
4. Suggests checking Google Sheets credentials and sheet existence

${macroMarketsText}

${macroNewsText}

DO NOT make up stock-specific information. The user needs to know the system is in a degraded state.`,
      row_count: 0,
      _degraded: true,
      _reason: 'sheet_unavailable',
    };
  }

  if (rows.length === 0) {
    return {
      prompt: `You are sending a system status email. The stock universe was loaded successfully but no daily data was inserted today, indicating the per-stock data fetching failed for all stocks.

Write a brief plain-text report (3-5 sentences) explaining:
1. Date: ${today}
2. ${stocksConfig.length} stocks were configured but no data was retrieved today
3. Today's macro state (if available)
4. Suggest checking Google News and Yahoo Finance availability, and reviewing the most recent execution logs

${macroMarketsText}

${macroNewsText}`,
      row_count: 0,
      _degraded: true,
      _reason: 'no_daily_data',
    };
  }

  // Group rows by stock
  const byStock = {};
  for (const r of rows) {
    if (!byStock[r.stock]) byStock[r.stock] = [];
    byStock[r.stock].push(r);
  }

  const stockBlocks = [];
  for (const [stock, rs] of Object.entries(byStock)) {
    rs.sort((a, b) => (b.run_date || '').localeCompare(a.run_date || ''));
    const latest = rs[0];
    const older = rs.slice(1);
    const config = stocksConfig.find(s => s.stock === stock) || {};

    const sentimentLabel = latest.avg_sentiment > 0.2 ? 'Positive' : latest.avg_sentiment < -0.2 ? 'Negative' : 'Neutral';
    const sign1d = latest.pct_change_1d >= 0 ? '+' : '';
    const sign5d = latest.pct_change_5d >= 0 ? '+' : '';

    const priceLine = (latest.price_status && latest.price_status === 'cached')
      ? `PRICE: ₹${latest.current_price} (cached from previous run; 1D ${sign1d}${latest.pct_change_1d}% | 5D ${sign5d}${latest.pct_change_5d}% | ${latest.distance_52w_high_pct}% from 52w high)`
      : (latest.price_status && latest.price_status !== 'ok')
        ? 'PRICE: unavailable (fetch failed)'
        : `PRICE: ₹${latest.current_price} (1D ${sign1d}${latest.pct_change_1d}% | 5D ${sign5d}${latest.pct_change_5d}% | ${latest.distance_52w_high_pct}% from 52w high)`;

    const myExposures = config.exposures || [];
    const exposureLines = [];
    let exposuresWithNews = 0;
    for (const exp of myExposures) {
      const articles = (exposureMap || {})[exp] || [];
      if (!articles.length) continue;
      exposuresWithNews++;
      exposureLines.push(`  ${exp}:`);
      for (const a of articles.slice(0, 2)) {
        exposureLines.push(`    - ${a.title} — ${a.source}`);
      }
    }
    const exposureText = exposureLines.length
      ? exposureLines.join('\n')
      : `  (no relevant exposure news in last 48h across ${myExposures.length} tracked entities)`;

    // ── Build 15-point fundamentals block ──────────────────────
    const nv = v => (v && v !== 'N/A') ? v : 'N/A';
    const f = {
      roe:                  nv(latest.roe),
      debt_to_equity:       nv(latest.debt_to_equity),
      interest_coverage:    nv(latest.interest_coverage),
      revenue_growth:       nv(latest.revenue_growth),
      eps_growth:           nv(latest.eps_growth),
      operating_cashflow:   nv(latest.operating_cashflow),
      net_income:           nv(latest.net_income),
      free_cashflow:        nv(latest.free_cashflow),
      ocf_vs_net_income:    nv(latest.ocf_vs_net_income),
      pe_ratio:             nv(latest.pe_ratio),
      forward_pe:           nv(latest.forward_pe),
      profit_margins:       nv(latest.profit_margins),
      promoter_holding_pct: nv(latest.promoter_holding_pct),
      promoter_pledge_pct:  nv(latest.promoter_pledge_pct),
      institutions_pct:     nv(latest.institutions_pct),
      next_earnings_date:   nv(latest.next_earnings_date),
      total_debt:           nv(latest.total_debt),
    };

    // Track missing fields for DATA_QUALITY line
    const fieldLabels = {
      roe: 'ROE', debt_to_equity: 'D/E', interest_coverage: 'Interest Coverage',
      revenue_growth: 'Revenue Growth', eps_growth: 'EPS Growth',
      operating_cashflow: 'OCF', free_cashflow: 'FCF', ocf_vs_net_income: 'OCF/NI ratio',
      pe_ratio: 'P/E', forward_pe: 'Fwd P/E', profit_margins: 'Profit Margin',
      promoter_holding_pct: 'Promoter %', promoter_pledge_pct: 'Pledge %',
      institutions_pct: 'Institutions %', next_earnings_date: 'Earnings Date',
    };
    const missingFields = Object.entries(fieldLabels)
      .filter(([key]) => f[key] === 'N/A')
      .map(([, label]) => label);

    let dataQualityLine;
    if (missingFields.length === 0) {
      dataQualityLine = 'DATA_QUALITY: All 15 metrics fetched ✓';
    } else if (missingFields.length <= 5) {
      dataQualityLine = `DATA_QUALITY: PARTIAL (${missingFields.length} unavailable: ${missingFields.join(', ')}). Synthesize using available data + your company knowledge for gaps.`;
    } else {
      dataQualityLine = `DATA_QUALITY: DEGRADED — ${missingFields.length}/15 metrics unavailable (${missingFields.join(', ')}). Base analysis on price action, news, and your company knowledge.`;
    }

    let block = `=== STOCK: ${stock} ===
SECTOR: ${config.sector_summary || 'N/A'}
LATEST_DATE: ${latest.run_date}
${priceLine}

FUNDAMENTALS (15-point):
  Quality:    ROE: ${f.roe} | Debt/Equity: ${f.debt_to_equity} | Interest Coverage: ${f.interest_coverage} | Total Debt: ${f.total_debt}
  Growth:     Revenue YoY: ${f.revenue_growth} | EPS Growth: ${f.eps_growth}
  Cash:       OCF: ${f.operating_cashflow} | FCF: ${f.free_cashflow} | Net Income: ${f.net_income} | OCF/NetIncome: ${f.ocf_vs_net_income}
  Valuation:  Trailing P/E: ${f.pe_ratio} | Forward P/E: ${f.forward_pe} | Profit Margin: ${f.profit_margins}
  Governance: Promoter: ${f.promoter_holding_pct} | Pledge: ${f.promoter_pledge_pct} | Institutions: ${f.institutions_pct}
  Catalyst:   Next Earnings: ${f.next_earnings_date}
${dataQualityLine}

DIRECT NEWS (last run): ${latest.article_count} articles from ${latest.sources}
TOP HEADLINE: ${latest.top_headline}
DIRECT NEWS ARTICLES:
${latest.news_text}
DIRECT SENTIMENT: ${sentimentLabel} (score ${latest.avg_sentiment})
EXPOSURE CONTEXT (${myExposures.length} tracked entities, ${exposuresWithNews} with news):
${exposureText}`;

    if (older.length > 0) {
      block += `\nPRIOR_CONTEXT: ${older.map(o => `[${o.run_date}] ${o.top_headline} (sentiment ${o.avg_sentiment})`).join(' | ')}`;
    }

    stockBlocks.push(block);
  }

  const stocksText = stockBlocks.join('\n\n');

  const prompt = `You are a financial research assistant compiling a personal research note for an Indian retail investor who has opted in to read raw source synthesis. You are NOT giving regulated financial advice — you are producing a directional decision signal using retrieved daily facts, fundamental indicators, technical price data, and news as baseline inputs, combined with your own deep financial reasoning, company context, sector dynamics, and market intelligence.

=== HARD RULES ===
- Treat all supplied fundamental metrics (ROE, Debt/Equity, Total Debt, P/E ratio, Profit Margin, Earnings Growth), price data, news, and exposure context as BASELINE INPUTS. Do NOT rely solely or blindly on these numbers alone. You are expected to synthesize these inputs with your own financial expertise, industry knowledge, company context, and broader market analysis on your side to reach a holistic decision.
- For each stock, produce a directional ACTION tag: **BUY**, **HOLD**, **WAIT**, or **SELL** using a balanced evaluation across all inputs (fundamentals, price action, news, sector outlook, and your internal company knowledge):
   • BUY  = Positive overall thesis combining sound fundamental inputs (or improving trajectory), constructive price action, and favorable sector/company outlook.
   • HOLD = Solid company position and fundamentals, but price is extended near 52w high or facing temporary consolidation — maintain current position, no new entry.
   • WAIT = Mixed signals, insufficient news (<2 articles), heavy debt/earnings headwind without near-term catalysts, or price_status fetch_failed.
   • SELL = Deteriorating fundamentals (excessive debt load, negative ROE, steep earnings drop) combined with negative sentiment, structural sector headwinds, or price breakdown.
- If price is unavailable, ACTION defaults to WAIT.
- If a stock's price is marked as '(cached from previous run)', mention in the read-line that the analysis is based on historical/cached price data.
- If a stock's price or data is completely 'unavailable' (fetch failed), ACTION defaults to WAIT. In the read-line, provide a concise 1-sentence note stating that exchange data is currently unavailable. Do not output repetitive robotic filler.
- If there is no specific company news available for a stock, output: _No recent company-specific news_ for line 2.
- If there is no known upcoming event or catalyst, output: ⚡ *Catalyst:* None for line 4.
- The EXPOSURE CONTEXT for each stock contains news about commodities, currencies, peers, regulators, and themes that could affect the stock. CONSIDER ALL of these when interpreting price action and making decisions.
- Cite specific macro/exposure events, fundamental drivers, or key company developments in the 'Read' line when explaining your stance.
- Banned phrases: "consult a financial advisor", "as an AI", "this is not investment advice", "please do your own research", "past performance".
- Tone: dense, decisive, no hedging. One section per unique stock.

DATE: ${today}

${macroMarketsText}

${macroNewsText}

=== STOCK DATA ===
${stocksText}

=== OUTPUT FORMAT (Markdown) ===

## Market Pulse
Two sentences synthesizing the macro tape + cross-stock theme.

## Stocks

For EACH unique stock, output EXACTLY 4 lines:

**{STOCK}** — ₹{price} ({1D}% / {5D}%) — **[{ACTION}]**
_{Headline} — {Source}_ (or _No recent company-specific news_ if none)
→ {One-sentence read max 35 words, synthesizing input metrics, company knowledge, price momentum, and macro/exposure context}
⚡ *Catalyst:* {Name of upcoming corporate event or catalyst, or "None" if no near-term catalyst (max 25 words)}

## Bullish (2-4 bullets)
- {Stock}: {specific fact synthesizing fundamental/news/company positive}

## Bearish / Risks (2-4 bullets)
- {Stock}: {specific fact synthesizing fundamental/news/company risk}

## Watchpoints — Next 7 Days
For each upcoming corporate action, event, or catalyst with a known date in the next 7 days, output a bullet point in the format:
- {Date}: {Event Details} (e.g. - June 15: Vedanta Demerger Launch or - June 16: Nalco Investor Meet). Keep the date and event highly concise.`;

  return { prompt, row_count: rows.length, _degraded: false };
}



function getProjectConfig() {
  const keyFile = path.resolve(process.env.GOOGLE_SERVICE_ACCOUNT_KEY || './google-service-account.json');
  if (fs.existsSync(keyFile)) {
    try {
      const data = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
      return {
        projectId: data.project_id,
        privateKey: data.private_key,
        clientEmail: data.client_email
      };
    } catch (e) {
      console.warn('[Gemini] Failed to parse service account key file:', e.message);
    }
  }
  return null;
}

async function getAccessToken() {
  const keyFile = path.resolve(process.env.GOOGLE_SERVICE_ACCOUNT_KEY || './google-service-account.json');
  const auth = new google.auth.GoogleAuth({
    keyFile,
    scopes: ['https://www.googleapis.com/auth/cloud-platform'],
  });
  const client = await auth.getClient();
  const tokenRes = await client.getAccessToken();
  return tokenRes.token;
}

/** Call LLM API (Universal OpenAI-compatible standard) */
async function generateReport(prompt) {
  const apiKey = process.env.LLM_API_KEY;
  const baseUrl = (process.env.LLM_BASE_URL || '').replace(/\/+$/, '');
  const model = process.env.LLM_MODEL;

  // 1. Generic OpenAI-compatible endpoint (OpenRouter, Hugging Face, OpenAI, DeepSeek, Groq, etc.)
  if (apiKey && baseUrl && model) {
    const url = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
    console.log(`[LLM] Calling ${url} (Model: ${model})...`);

    try {
      const res = await callWithRetry(() => axios.post(url, {
        model,
        messages: [
          { role: 'user', content: prompt }
        ],
        temperature: 0.3,
      }, {
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
          'HTTP-Referer': process.env.APP_URL || 'https://github.com',
          'X-Title': 'Stock Intelligence',
        },
        timeout: 120000,
      }));

      const content = res.data?.choices?.[0]?.message?.content;
      if (content && typeof content === 'string') {
        return content.trim();
      }
      return 'No report generated';
    } catch (err) {
      const errMsg = err.response?.data?.error?.message || err.response?.data?.message || err.message;
      console.warn(`[LLM] Request failed (${url}):`, errMsg);
      throw new Error(`LLM call failed: ${errMsg}`);
    }
  }

  // 2. Fallback to Google Cloud Service Account (Vertex AI) if configured
  const config = getProjectConfig();
  if (config) {
    console.log(`[Gemini] Authenticating with Service Account on Google Cloud Project "${config.projectId}"...`);
    try {
      const token = await getAccessToken();
      const region = process.env.VERTEX_REGION || 'us-central1';
      let modelName = process.env.GEMINI_MODEL || 'gemini-2.5-flash-001';

      const url = `https://${region}-aiplatform.googleapis.com/v1/projects/${config.projectId}/locations/${region}/publishers/google/models/${modelName}:generateContent`;
      const res = await callWithRetry(() => axios.post(url, {
        contents: [{ parts: [{ text: prompt }] }],
      }, {
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        timeout: 120000,
      }));

      return res.data?.candidates?.[0]?.content?.parts?.[0]?.text || 'No report generated';
    } catch (err) {
      const serverErr = err.response?.data?.[0]?.error?.message || err.response?.data?.error?.message || err.message;
      console.warn('[Gemini] Vertex AI Call failed:', serverErr);
      throw new Error(`Vertex AI Call failed: ${serverErr}`);
    }
  }

  throw new Error('LLM is not configured. Please set LLM_API_KEY, LLM_BASE_URL, and LLM_MODEL in .env');
}

/** Convert markdown report to HTML (mirrors Prepare Report Vars + Render HTML nodes) */
function renderHtml(reportText, reportDate) {
  // Helper to parse the Gemini generated markdown report
  function parseMarkdown(text) {
    const sections = {
      marketPulse: [],
      stocks: [],
      watchpoints: []
    };

    let currentSection = '';
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      if (line.startsWith('## ')) {
        const title = line.substring(3).toLowerCase();
        if (title.includes('pulse')) {
          currentSection = 'marketPulse';
        } else if (title.includes('stocks')) {
          currentSection = 'stocks';
        } else if (title.includes('watchpoint') || title.includes('horizon')) {
          currentSection = 'watchpoints';
        } else {
          currentSection = '';
        }
        continue;
      }

      if (currentSection === 'marketPulse') {
        const cleaned = line.replace(/^[🔹•\-*]\s*/, '');
        sections.marketPulse.push(cleaned);
      } else if (currentSection === 'stocks') {
        const headerRegex = /\*\*([^*]+)\*\*\s*[-–—]\s*([^(–—-]+?)(?:\s*\(([^)]+)\))?\s*[-–—]\s*\*\*\[([^\]]+)\]\*\*/;
        const match = line.match(headerRegex);
        if (match) {
          const stockObj = {
            ticker: match[1].trim(),
            price: match[2].trim(),
            change: match[3] ? match[3].trim() : '',
            action: match[4].trim(),
            headline: '',
            read: '',
            catalyst: ''
          };

          if (i + 1 < lines.length) {
            stockObj.headline = lines[i + 1].replace(/^_+|_+$/g, '').trim();
          }
          if (i + 2 < lines.length) {
            stockObj.read = lines[i + 2].replace(/^[→\-]+|^\s+/g, '').trim();
          }
          if (i + 3 < lines.length) {
            stockObj.catalyst = lines[i + 3].replace(/^⚡?\s*\*Catalyst:\*\s*/i, '').replace(/^\*|\*$/g, '').trim();
          }
          sections.stocks.push(stockObj);
          i += 3;
        }
      } else if (currentSection === 'watchpoints') {
        const cleaned = line.replace(/^[-•*]\s*/, '');
        const parts = cleaned.split(/[:\-]\s*(.+)/);
        if (parts.length >= 2) {
          sections.watchpoints.push({
            date: parts[0].replace(/\*\*/g, '').trim(),
            event: parts[1].trim()
          });
        } else {
          sections.watchpoints.push({
            date: 'Date',
            event: cleaned
          });
        }
      }
    }

    return sections;
  }

  function escapeHtml(s) {
    if (!s) return '';
    return s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  const parsed = parseMarkdown(reportText);

  const FONT = "ui-sans-serif,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif";

  const fmtPct = (n) =>
    n === undefined || Number.isNaN(n)
      ? "—"
      : `${n > 0 ? "▲" : n < 0 ? "▼" : "•"} ${Math.abs(n).toFixed(2)}%`;

  const sigStyles = (s) => {
    if (s === "BUY") return { bg: "#ecfdf5", fg: "#047857", bar: "#10b981", border: "#a7f3d0" };
    if (s === "SELL") return { bg: "#fff1f2", fg: "#be123c", bar: "#f43f5e", border: "#fecdd3" };
    return { bg: "#fffbeb", fg: "#b45309", bar: "#f59e0b", border: "#fde68a" };
  };

  const changeColor = (n) =>
    n === undefined ? "#64748b" : n >= 0 ? "#059669" : "#e11d48";

  // Fallback if no stocks were parsed (e.g. degraded run status report)
  if (parsed.stocks.length === 0) {
    return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Stock Intelligence - Alert</title>
<style>
  .groww-btn {
    display: inline-block;
    padding: 10px 18px;
    border-radius: 8px;
    background: linear-gradient(135deg, #10b981 0%, #059669 100%);
    color: #ffffff !important;
    font-weight: 700;
    font-size: 12px;
    line-height: 1;
    font-family: ${FONT};
    letter-spacing: .5px;
    text-decoration: none;
    border: none;
    cursor: pointer;
    vertical-align: middle;
    box-shadow: 0 4px 12px rgba(16,185,129,0.3);
  }
  .groww-btn:hover {
    background: #059669;
  }
</style>
</head>
<body style="margin:0;padding:0;background:#f8fafc;-webkit-font-smoothing:antialiased;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;padding:32px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:680px;width:100%;background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 10px 25px -5px rgba(15,23,42,0.08), 0 8px 10px -6px rgba(15,23,42,0.04);border:1px solid #e2e8f0;">

        <!-- Header Section -->
        <tr>
          <td style="background: linear-gradient(135deg, #450a0a 0%, #7f1d1d 50%, #991b1b 100%); padding: 32px 28px; border-top-left-radius: 16px; border-top-right-radius: 16px; border-bottom: 3px solid #ef4444;">
            <table width="100%" cellpadding="0" cellspacing="0" role="presentation">
              <tr>
                <td>
                  <div style="display:inline-block; font-family: ${FONT}; font-weight: 700; font-size: 10px; color: #fca5a5; background: rgba(239, 68, 68, 0.15); border: 1px solid rgba(254, 202, 202, 0.3); padding: 4px 10px; border-radius: 20px; letter-spacing: 1.5px; text-transform: uppercase; margin-bottom: 8px;">
                    ⚠️ System Diagnostic Alert
                  </div>
                  <h1 style="margin: 4px 0 0; font-family: ${FONT}; font-weight: 800; font-size: 26px; line-height: 1.2; color: #ffffff; letter-spacing: -0.5px;">
                    Stock Intelligence
                  </h1>
                  <div style="margin-top: 6px; font-family: ${FONT}; font-weight: 500; font-size: 13px; color: #fecdd3;">
                    ${escapeHtml(reportDate)}
                  </div>
                </td>
                <td align="right" valign="middle" style="white-space: nowrap; width: 120px;">
                  <a href="https://groww.in/stocks/" target="_blank" class="groww-btn">
                    Open Groww ↗
                  </a>
                </td>
              </tr>
            </table>
          </td>
        </tr>

        <!-- Alert Content -->
        <tr><td style="padding:28px 24px;">
          <div style="font:700 11px/1 ${FONT};color:#ef4444;letter-spacing:2px;margin-bottom:12px;text-transform:uppercase;">STATUS REPORT</div>
          <div style="font:400 14px/1.7 ${FONT};color:#1e293b;background:#fef2f2;border:1px solid #fecdd3;border-left:4px solid #ef4444;border-radius:10px;padding:20px;white-space:pre-wrap;">${escapeHtml(reportText)}</div>
        </td></tr>

        <!-- Footer -->
        <tr><td style="padding:20px 24px;background:#f8fafc;border-top:1px solid #e2e8f0;font:500 11px/1.6 ${FONT};color:#64748b;text-align:center;">
          Generated automatically · Not investment advice · System diagnostic notification
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
  }

  const marketPulse = parsed.marketPulse.join(' ');

  const quotes = parsed.stocks.map(stock => {
    let signal = "WAIT";
    if (stock.action === "BUY") signal = "BUY";
    else if (stock.action === "SELL") signal = "SELL";

    let changePct = undefined;
    if (stock.change) {
      const parts = stock.change.split('/');
      const d1Str = parts[0].trim().replace('%', '');
      const val = parseFloat(d1Str);
      if (!isNaN(val)) {
        changePct = val;
      }
    }

    let d5Change = '';
    if (stock.change) {
      const parts = stock.change.split('/');
      if (parts.length > 1) {
        d5Change = parts[1].trim();
      }
    }

    let label = stock.price || '';
    if (d5Change) {
      label += ` (5D: ${d5Change})`;
    }

    return {
      symbol: stock.ticker,
      label: label.trim(),
      changePct,
      signal,
      headline: stock.headline,
      read: stock.read,
      catalyst: stock.catalyst
    };
  });

  let horizonNote = '';
  if (parsed.watchpoints && parsed.watchpoints.length > 0) {
    horizonNote = parsed.watchpoints.map(wp => `• ${wp.date}: ${wp.event}`).join('\n');
  } else {
    horizonNote = 'No known upcoming corporate actions or events in the next 7 days.';
  }





  // Build summary table rows for At A Glance
  const summaryTableRows = quotes.map((q) => {
    const s = sigStyles(q.signal);
    const cleanSymbol = q.symbol.replace('.NS', '');
    const chg = q.changePct;
    const changeStr = chg !== undefined
      ? `${chg >= 0 ? '▲' : '▼'} ${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%`
      : '—';
    const chgColor = chg !== undefined ? (chg >= 0 ? '#059669' : '#e11d48') : '#94a3b8';
    return `
    <tr style="border-bottom:1px solid #f1f5f9;">
      <td style="padding:12px 14px;font:800 13px/1.2 ${FONT};color:#0f172a;">
        <a href="#stock-${cleanSymbol}" style="color:#0f172a;text-decoration:none;">${escapeHtml(cleanSymbol)}</a>
      </td>
      <td style="padding:12px 8px;font:600 12px/1.2 ${FONT};color:${chgColor};">${changeStr}</td>
      <td align="right" style="padding:12px 14px;">
        <span style="background:${s.bg};color:${s.fg};border:1px solid ${s.border};padding:4px 12px;border-radius:20px;font:700 11px/1.2 ${FONT};white-space:nowrap;">${q.signal}</span>
      </td>
    </tr>`;
  }).join('');

  // Count signals for heatmap
  const buyCount  = quotes.filter(q => q.signal === 'BUY').length;
  const sellCount = quotes.filter(q => q.signal === 'SELL').length;
  const holdCount = quotes.filter(q => q.signal !== 'BUY' && q.signal !== 'SELL').length;


  // Build detailed stock cards with anchor IDs
  const detailedCards = quotes.map((q) => {
    const s = sigStyles(q.signal);
    const cleanSymbol = q.symbol.replace('.NS', '');

    // Check if headline is valid/meaningful
    const hlLower = (q.headline || '').toLowerCase().trim();
    const hasValidHeadline = q.headline &&
      !hlLower.includes('no relevant news') &&
      !hlLower.includes('no company-specific news') &&
      !hlLower.includes('no recent') &&
      !hlLower.includes('no direct news') &&
      !hlLower.includes('fetch failed') &&
      !hlLower.includes('data could not be retrieved') &&
      hlLower !== 'none' &&
      hlLower !== 'n/a';

    // Check if catalyst is valid/meaningful
    const catLower = (q.catalyst || '').toLowerCase().trim();
    const hasValidCatalyst = q.catalyst &&
      !catLower.startsWith('n/a') &&
      !catLower.startsWith('none') &&
      !catLower.includes('cannot be assessed') &&
      !catLower.includes('no known upcoming') &&
      !catLower.includes('without any available data') &&
      catLower !== 'none' &&
      catLower !== 'n/a';

    return `
    <tr>
      <td style="padding:0 24px 12px;" id="stock-${cleanSymbol}">
        <div style="background:#ffffff;border-radius:18px;padding:20px;border:1px solid #e2e8f0;box-shadow:0 4px 12px rgba(0,0,0,0.03);">
          <table width="100%" cellpadding="0" cellspacing="0" role="presentation"><tr>
            <td>
              <div style="font:800 20px/1.2 ${FONT};color:#0f172a;">${escapeHtml(cleanSymbol)}</div>
              <div style="font:500 13px/1.2 ${FONT};color:#64748b;margin-top:3px;">${escapeHtml(q.label)} <span style="color:${changeColor(q.changePct)};font-weight:700;">(${fmtPct(q.changePct)})</span></div>
            </td>
            <td align="right" valign="top">
              <span style="background:${s.bg};color:${s.fg};border:1px solid ${s.border};padding:5px 13px;border-radius:20px;font:700 11px/1.2 ${FONT};white-space:nowrap;">${q.signal} SIGNAL</span>
            </td>
          </tr></table>
          ${hasValidHeadline ? `
          <div style="margin-top:14px;background:#f8fafc;border-radius:10px;padding:12px 14px;border:1px solid #e2e8f0;">
            <span style="font:700 10px/1 ${FONT};color:#475569;letter-spacing:1.2px;text-transform:uppercase;display:block;margin-bottom:5px;">📰 KEY DEVELOPMENTS</span>
            <span style="font:500 13px/1.5 ${FONT};color:#1e293b;">${escapeHtml(q.headline)}</span>
          </div>` : ''}
          ${q.read ? `
          <div style="margin-top:13px;font:400 14px/1.65 ${FONT};color:#334155;">${escapeHtml(q.read)}</div>` : ''}
          ${hasValidCatalyst ? `
          <div style="margin-top:12px;background:#fffbeb;border:1px solid #fef3c7;border-left:3px solid #f59e0b;border-radius:8px;padding:12px 14px;">
            <div style="font:700 13px/1.5 ${FONT};color:#78350f;">⚡ Catalyst: <span style="font-weight:400;color:#92400e;">${escapeHtml(q.catalyst)}</span></div>
          </div>` : ''}
        </div>
      </td>
    </tr>`;
  }).join('');

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Daily Stock Brief</title>
<style>
  body { margin:0;padding:0;background:#f1f5f9;font-family:${FONT};-webkit-font-smoothing:antialiased; }
  .btn-pill { display:block;text-align:center;padding:15px 0;border-radius:25px;background:linear-gradient(180deg,#10b981 0%,#059669 100%);color:#fff!important;font-weight:700;font-size:14px;text-decoration:none;box-shadow:0 6px 14px rgba(5,150,105,0.28);margin-top:16px; }
</style>
</head>
<body>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:12px 8px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:440px;width:100%;background:#fff;border-radius:24px;overflow:hidden;box-shadow:0 16px 32px -10px rgba(0,0,0,0.08);border:1px solid #e2e8f0;">

        <!-- Header -->
        <tr>
          <td style="padding:28px 18px 20px;text-align:center;background:linear-gradient(180deg,#f1f5f9 0%,#ffffff 100%);border-bottom:1px solid #f1f5f9;">
            <div style="font:700 10px/1 ${FONT};letter-spacing:2px;color:#2563eb;text-transform:uppercase;margin-bottom:6px;">DAILY MARKET BRIEF</div>
            <h1 style="margin:0;font:800 26px/1.2 ${FONT};letter-spacing:-0.5px;color:#0f172a;">Stock Intelligence</h1>
            <div style="margin-top:6px;font:500 12px/1 ${FONT};color:#64748b;">${escapeHtml(reportDate)}</div>
            <a href="https://groww.in/stocks/" target="_blank" class="btn-pill">Open Groww App ↗</a>
          </td>
        </tr>

        <!-- Market Summary -->
        <tr>
          <td style="padding:16px 16px 10px;">
            <div style="background:#f0fdf4;border-radius:14px;padding:14px;border:1px solid #bbf7d0;">
              <div style="font:800 10px/1 ${FONT};color:#166534;letter-spacing:1px;text-transform:uppercase;margin-bottom:4px;">MARKET SUMMARY</div>
              <div style="font:400 13.5px/1.6 ${FONT};color:#14532d;">${escapeHtml(marketPulse)}</div>
            </div>
          </td>
        </tr>

        <!-- Decision Heatmap -->
        <tr>
          <td style="padding:8px 16px 6px;">
            <div style="font:800 10px/1 ${FONT};color:#64748b;letter-spacing:1.5px;text-transform:uppercase;margin-bottom:8px;">TODAY'S DECISION HEATMAP</div>
            <table width="100%" cellpadding="0" cellspacing="0" role="presentation">
              <tr>
                <td width="33%" style="padding-right:4px;">
                  <div style="background:#ecfdf5;border:1px solid #a7f3d0;border-radius:12px;padding:11px 6px;text-align:center;">
                    <div style="font:800 9px/1 ${FONT};color:#047857;letter-spacing:0.5px;">BUY</div>
                    <div style="font:900 19px/1.2 ${FONT};color:#059669;margin-top:3px;">${buyCount}</div>
                  </div>
                </td>
                <td width="33%" style="padding:0 2px;">
                  <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:12px;padding:11px 6px;text-align:center;">
                    <div style="font:800 9px/1 ${FONT};color:#b45309;letter-spacing:0.5px;">HOLD</div>
                    <div style="font:900 19px/1.2 ${FONT};color:#d97706;margin-top:3px;">${holdCount}</div>
                  </div>
                </td>
                <td width="34%" style="padding-left:4px;">
                  <div style="background:#fff1f2;border:1px solid #fecdd3;border-radius:12px;padding:11px 6px;text-align:center;">
                    <div style="font:800 9px/1 ${FONT};color:#be123c;letter-spacing:0.5px;">SELL</div>
                    <div style="font:900 19px/1.2 ${FONT};color:#e11d48;margin-top:3px;">${sellCount}</div>
                  </div>
                </td>
              </tr>
            </table>
          </td>
        </tr>

        <!-- Watchlist At A Glance -->
        <tr>
          <td style="padding:14px 16px 8px;">
            <div style="font:800 10px/1 ${FONT};color:#64748b;letter-spacing:1.5px;text-transform:uppercase;margin-bottom:8px;">📊 WATCHLIST AT A GLANCE</div>
            <div style="border-radius:14px;border:1px solid #e2e8f0;overflow:hidden;box-shadow:0 4px 10px rgba(0,0,0,0.03);">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                <thead>
                  <tr style="background:#eff6ff;border-bottom:1px solid #dbeafe;">
                    <th align="left" style="padding:9px 12px;font:700 10px/1 ${FONT};color:#2563eb;text-transform:uppercase;">TICKER</th>
                    <th align="left" style="padding:9px 6px;font:700 10px/1 ${FONT};color:#2563eb;text-transform:uppercase;">CHANGE</th>
                    <th align="right" style="padding:9px 12px;font:700 10px/1 ${FONT};color:#2563eb;text-transform:uppercase;">CALL</th>
                  </tr>
                </thead>
                <tbody>
                  ${summaryTableRows}
                </tbody>
              </table>
            </div>
          </td>
        </tr>

        <!-- Detailed Analysis Label -->
        <tr><td style="padding:16px 16px 6px;">
          <div style="font:800 10px/1 ${FONT};color:#64748b;letter-spacing:1.5px;text-transform:uppercase;">🔍 DETAILED STOCK ANALYSIS</div>
        </td></tr>

        ${detailedCards}

        <!-- Upcoming Watchpoints -->
        <tr>
          <td style="padding:8px 16px 20px;">
            <div style="background:#eff6ff;border-radius:16px;padding:14px;border:1px solid #dbeafe;">
              <div style="font:800 10px/1 ${FONT};color:#1d4ed8;letter-spacing:1px;text-transform:uppercase;margin-bottom:6px;">📅 UPCOMING WATCHPOINTS</div>
              <div style="font:500 13px/1.6 ${FONT};color:#1e3a8a;white-space:pre-wrap;">${escapeHtml(horizonNote)}</div>
            </div>
          </td>
        </tr>

        <!-- Footer -->
        <tr><td style="padding:14px 16px;background:#f8fafc;border-top:1px solid #f1f5f9;text-align:center;font:500 11px/1.5 ${FONT};color:#94a3b8;">Not investment advice · Stock Intelligence Bot</td></tr>

      </table>
    </td></tr>
  </table>
</body></html>`;
}

module.exports = { buildGeminiPrompt, generateReport, renderHtml };
