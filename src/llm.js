'use strict';

const axios = require('axios');
const { getConfig } = require('./config');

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
      console.warn(`[LLM] Attempt ${attempt} failed with transient error: ${err.message}. Retrying in ${delayMs}ms...`);
      await new Promise(r => setTimeout(r, delayMs));
      delayMs *= 2;
    }
  }
}

/** Build the LLM prompt from normalized in-memory stock models */
function buildGeminiPrompt({ stocks = [], rows = [], macroMarketsText = '', macroNewsText = '', stocksConfig = [] }) {
  const today = new Date().toISOString().split('T')[0];
  const stockList = stocks.length > 0 ? stocks : rows;

  if (stockList.length === 0) {
    return {
      prompt: `You are sending a system status email. The stock universe was loaded successfully but no daily data was collected today.

Write a brief plain-text report (3-5 sentences) explaining:
1. Date: ${today}
2. ${stocksConfig.length} stocks were configured but no data was retrieved today
3. Today's macro state (if available)
4. Suggest checking network sources and logs

${macroMarketsText}

${macroNewsText}`,
      row_count: 0,
      _degraded: true,
      _reason: 'no_daily_data',
    };
  }

  const stockBlocks = [];
  for (const item of stockList) {
    const stock = item.stock || item.ticker;
    const config = stocksConfig.find(s => (s.stock || s.ticker) === stock) || {};
    const price = item.price || { current_price: item.current_price, status: item.price_status };
    const fundamentals = item.fundamentals || {};
    const metrics = item.metrics || {
      pct_change_1d: item.pct_change_1d,
      pct_change_5d: item.pct_change_5d,
      distance_52w_high_pct: item.distance_52w_high_pct,
      avg_sentiment: item.avg_sentiment,
    };
    const qualityGate = item.quality_gate || { status: 'PASS', warnings: [] };
    const news = item.news || [];

    const sentimentLabel = metrics.avg_sentiment > 0.2 ? 'Positive' : metrics.avg_sentiment < -0.2 ? 'Negative' : 'Neutral';
    const sign1d = metrics.pct_change_1d != null && metrics.pct_change_1d >= 0 ? '+' : '';
    const sign5d = metrics.pct_change_5d != null && metrics.pct_change_5d >= 0 ? '+' : '';

    let priceLine;
    if (price.current_price != null) {
      const p1 = metrics.pct_change_1d != null ? `1D ${sign1d}${metrics.pct_change_1d}%` : '1D N/A';
      const p5 = metrics.pct_change_5d != null ? `5D ${sign5d}${metrics.pct_change_5d}%` : '5D N/A';
      const pDist = metrics.distance_52w_high_pct != null ? `${metrics.distance_52w_high_pct}% from 52w high` : '52w N/A';
      priceLine = `PRICE: ₹${price.current_price} (${p1} | ${p5} | ${pDist})`;
    } else {
      priceLine = 'PRICE: unavailable (fetch failed)';
    }

    const myExposures = config.exposures || item.exposures || [];
    const exposureText = myExposures.length > 0
      ? `  Tracked Exposure Themes: ${myExposures.join(', ')}`
      : '  (no exposure terms configured in watchlist)';

    const nv = (v, suffix = '') => (v != null ? `${v}${suffix}` : 'null');
    const f = {
      roe: nv(fundamentals.roe_pct ?? fundamentals.roe, '%'),
      debt_to_equity: nv(fundamentals.debt_to_equity, 'x'),
      revenue_growth: nv(fundamentals.revenue_growth_pct ?? fundamentals.revenue_growth, '%'),
      eps_growth: nv(fundamentals.eps_growth_pct ?? fundamentals.eps_growth, '%'),
      profit_margins: nv(fundamentals.profit_margin_pct ?? fundamentals.profit_margins, '%'),
      pe_ratio: nv(fundamentals.pe_ratio),
      forward_pe: nv(fundamentals.forward_pe),
      operating_cashflow: nv(fundamentals.operating_cashflow),
      net_income: nv(fundamentals.net_income),
      free_cashflow: nv(fundamentals.free_cashflow),
      promoter_holding_pct: nv(fundamentals.promoter_holding_pct, '%'),
      promoter_pledge_pct: nv(fundamentals.promoter_pledge_pct, '%'),
      institutions_pct: nv(fundamentals.institutions_pct, '%'),
      next_earnings_date: nv(fundamentals.next_earnings_date),
    };

    let newsArticlesText = 'No company-specific news available in last 36 hours';
    let topHeadline = 'None';
    if (news.length > 0) {
      topHeadline = news[0].title;
      newsArticlesText = news.map(n => `Title: ${n.title}\nSummary: ${n.snippet || ''} [Source: ${n.source}]`).join('\n\n');
    } else if (item.news_text) {
      newsArticlesText = item.news_text;
      topHeadline = item.top_headline || 'None';
    }

    const warningsText = qualityGate.warnings && qualityGate.warnings.length > 0
      ? ` (Warnings: ${qualityGate.warnings.join(', ')})`
      : '';

    let block = `=== STOCK: ${stock} ===
SECTOR: ${config.sector_summary || item.sector || 'N/A'}
${priceLine}

FUNDAMENTALS:
  Quality:    ROE: ${f.roe} | Debt/Equity: ${f.debt_to_equity} | Profit Margin: ${f.profit_margins}
  Growth:     Revenue YoY: ${f.revenue_growth} | EPS Growth: ${f.eps_growth}
  Cash:       OCF: ${f.operating_cashflow} | FCF: ${f.free_cashflow} | Net Income: ${f.net_income}
  Valuation:  Trailing P/E: ${f.pe_ratio} | Forward P/E: ${f.forward_pe}
  Governance: Promoter: ${f.promoter_holding_pct} | Pledge: ${f.promoter_pledge_pct} | Institutions: ${f.institutions_pct}
  Catalyst:   Next Earnings: ${f.next_earnings_date}
DATA_QUALITY_GATE: [${qualityGate.status}]${warningsText}

NEWS (${news.length} articles):
TOP HEADLINE: ${topHeadline}
ARTICLES:
${newsArticlesText}
SENTIMENT: ${sentimentLabel} (score ${metrics.avg_sentiment})
EXPOSURE CONTEXT:
${exposureText}`;

    stockBlocks.push(block);
  }

  const stocksText = stockBlocks.join('\n\n');

  const prompt = `You are a financial research assistant compiling a personal research note for an Indian retail investor. You are NOT giving regulated financial advice — you are producing a directional decision signal using retrieved daily facts, fundamental indicators, technical price data, and news as baseline inputs.

=== HARD RULES ===
- Treat all supplied fundamental metrics, price data, news, and exposure context as BASELINE INPUTS.
- DATA QUALITY GATE RULES:
   • If a metric is 'null', do NOT make definitive claims about it or hallucinate numbers.
   • If PRICE is unavailable, ACTION defaults to WAIT. In the read line state that market price data is currently unavailable.
   • If DATA_QUALITY_GATE is PARTIAL or DEGRADED, base analysis primarily on confirmed inputs and note the data limitation.
- For each stock, produce a directional ACTION tag: **BUY**, **HOLD**, **WAIT**, or **SELL**:
   • BUY  = Favorable overall thesis combining sound fundamentals/improving trajectory, constructive price action, and positive company outlook.
   • HOLD = Solid position, but price is consolidating or near 52w high — maintain existing position.
   • WAIT = Mixed signals, missing core data, or near-term headwinds.
   • SELL = Deteriorating fundamentals, excessive debt/pledge, steep earnings drop, or negative trend breakdown.
- If there is no company news for a stock, output: _No recent company-specific news_ for line 2.
- If there is no known upcoming catalyst, output: ⚡ *Catalyst:* None for line 4.
- Tone: dense, concise, decisive, no robotic filler. One block per unique stock.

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
→ {One-sentence read max 35 words, synthesizing metrics, price momentum, and company context}
⚡ *Catalyst:* {Name of upcoming corporate event or catalyst, or "None" (max 25 words)}

## Bullish (2-4 bullets)
- {Stock}: {specific positive fact}

## Bearish / Risks (2-4 bullets)
- {Stock}: {specific risk fact}

## Watchpoints — Next 7 Days
For each upcoming corporate action/catalyst with a known date, output:
- {Date}: {Event Details}`;

  return { prompt, row_count: stockList.length, _degraded: false };
}

async function generateReport(prompt) {
  const providerTiers = [
    {
      label: 'Primary',
      apiKey: getConfig('LLM_API_KEY'),
      baseUrl: (getConfig('LLM_BASE_URL') || '').replace(/\/+$/, ''),
      model: getConfig('LLM_MODEL'),
    },
    {
      label: 'Fallback #1',
      apiKey: getConfig('LLM_FALLBACK_1_API_KEY') || getConfig('LLM_API_KEY'),
      baseUrl: (getConfig('LLM_FALLBACK_1_BASE_URL') || getConfig('LLM_BASE_URL') || '').replace(/\/+$/, ''),
      model: getConfig('LLM_FALLBACK_1_MODEL'),
    },
    {
      label: 'Fallback #2',
      apiKey: getConfig('LLM_FALLBACK_2_API_KEY') || getConfig('LLM_API_KEY'),
      baseUrl: (getConfig('LLM_FALLBACK_2_BASE_URL') || getConfig('LLM_BASE_URL') || '').replace(/\/+$/, ''),
      model: getConfig('LLM_FALLBACK_2_MODEL'),
    },
  ].filter(t => t.apiKey && t.baseUrl && t.model);

  if (providerTiers.length === 0) {
    throw new Error('LLM is not configured. Please set LLM_API_KEY, LLM_BASE_URL, and LLM_MODEL in environment or app_config.');
  }

  for (let i = 0; i < providerTiers.length; i++) {
    const tier = providerTiers[i];
    const url = tier.baseUrl.endsWith('/chat/completions') ? tier.baseUrl : `${tier.baseUrl}/chat/completions`;
    console.log(`[LLM] Calling ${url} [${tier.label}: ${tier.model}]...`);

    try {
      const res = await callWithRetry(() => axios.post(url, {
        model: tier.model,
        messages: [
          { role: 'user', content: prompt }
        ],
        temperature: 0.3,
      }, {
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${tier.apiKey}`,
          'HTTP-Referer': getConfig('APP_URL') || 'https://github.com',
          'X-Title': 'Stock Intelligence',
        },
        timeout: 120000,
      }));

      if (res.data?.error) {
        throw new Error(res.data.error.message || JSON.stringify(res.data.error));
      }

      const content = res.data?.choices?.[0]?.message?.content;
      if (content && typeof content === 'string' && content.trim().length > 10) {
        return content.trim();
      }
      console.warn(`[LLM] Tier [${tier.label} - ${tier.model}] returned empty response. Trying fallback...`);
    } catch (err) {
      const errMsg = err.response?.data?.error?.message || err.response?.data?.message || err.message;
      console.warn(`[LLM] Tier [${tier.label} - ${tier.model}] failed: ${errMsg}`);
    }
  }

  throw new Error('All LLM providers failed. Check API keys and network connectivity.');
}

function renderHtml(reportText, reportDate) {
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

  const sigStyles = (s) => {
    if (s === "BUY") return { bg: "#ecfdf5", fg: "#047857", bar: "#10b981", border: "#a7f3d0" };
    if (s === "SELL") return { bg: "#fff1f2", fg: "#be123c", bar: "#f43f5e", border: "#fecdd3" };
    return { bg: "#fffbeb", fg: "#b45309", bar: "#f59e0b", border: "#fde68a" };
  };

  if (parsed.stocks.length === 0) {
    return `<!doctype html>
<html><head><meta charset="utf-8"><title>Stock Intelligence - Alert</title></head>
<body style="margin:0;padding:20px;background:#f8fafc;font-family:${FONT};">
  <div style="max-width:680px;margin:0 auto;background:#fff;border-radius:12px;padding:24px;border:1px solid #e2e8f0;">
    <h1 style="color:#ef4444;margin-top:0;">Stock Intelligence Alert</h1>
    <p style="color:#64748b;">${escapeHtml(reportDate)}</p>
    <div style="background:#fef2f2;border:1px solid #fecdd3;border-radius:8px;padding:16px;color:#1e293b;white-space:pre-wrap;">${escapeHtml(reportText)}</div>
  </div>
</body></html>`;
  }

  const buyCount = parsed.stocks.filter(s => s.action === 'BUY').length;
  const holdCount = parsed.stocks.filter(s => s.action === 'HOLD' || s.action === 'WAIT').length;
  const sellCount = parsed.stocks.filter(s => s.action === 'SELL').length;
  const marketPulse = parsed.marketPulse.join(' ') || 'Market monitoring in progress.';

  const summaryTableRows = parsed.stocks.map((s, idx) => {
    const isEven = idx % 2 === 0;
    const bg = isEven ? '#ffffff' : '#f8fafc';
    const st = sigStyles(s.action);
    const growwUrl = `https://groww.in/search?q=${encodeURIComponent(s.ticker.replace(/\.(NS|BO)$/i, ''))}`;

    return `
      <tr style="background:${bg};border-bottom:1px solid #f1f5f9;">
        <td style="padding:10px 12px;font:700 13px/1.3 ${FONT};">
          <a href="${growwUrl}" target="_blank" style="color:#0f172a;text-decoration:none;border-bottom:1px dotted #94a3b8;">${escapeHtml(s.ticker)}</a>
        </td>
        <td style="padding:10px 6px;font:600 12px/1.3 ${FONT};color:#334155;">
          ${escapeHtml(s.price)} <span style="font-size:11px;color:#64748b;">(${escapeHtml(s.change)})</span>
        </td>
        <td align="right" style="padding:10px 12px;">
          <span style="display:inline-block;padding:3px 8px;border-radius:6px;font:800 10px/1 ${FONT};background:${st.bg};color:${st.fg};border:1px solid ${st.border};">${escapeHtml(s.action)}</span>
        </td>
      </tr>
    `;
  }).join('');

  const detailedCards = parsed.stocks.map(s => {
    const st = sigStyles(s.action);
    const growwUrl = `https://groww.in/search?q=${encodeURIComponent(s.ticker.replace(/\.(NS|BO)$/i, ''))}`;

    return `
      <tr>
        <td style="padding:8px 16px;">
          <div style="background:#ffffff;border:1px solid #e2e8f0;border-left:4px solid ${st.bar};border-radius:12px;padding:16px;box-shadow:0 2px 6px rgba(0,0,0,0.02);">
            <table width="100%" cellpadding="0" cellspacing="0" role="presentation">
              <tr>
                <td>
                  <a href="${growwUrl}" target="_blank" style="font:800 16px/1.2 ${FONT};color:#0f172a;text-decoration:none;">${escapeHtml(s.ticker)}</a>
                  <span style="font:600 13px/1.2 ${FONT};color:#64748b;margin-left:8px;">${escapeHtml(s.price)} (${escapeHtml(s.change)})</span>
                </td>
                <td align="right">
                  <span style="display:inline-block;padding:4px 10px;border-radius:6px;font:800 11px/1 ${FONT};background:${st.bg};color:${st.fg};border:1px solid ${st.border};">${escapeHtml(s.action)}</span>
                </td>
              </tr>
            </table>

            <div style="margin-top:10px;font:italic 12px/1.4 ${FONT};color:#475569;">
              ${escapeHtml(s.headline)}
            </div>

            <div style="margin-top:8px;font:500 13px/1.5 ${FONT};color:#1e293b;">
              → ${escapeHtml(s.read)}
            </div>

            ${s.catalyst && s.catalyst.toLowerCase() !== 'none' ? `
            <div style="margin-top:8px;font:600 11.5px/1.4 ${FONT};color:#2563eb;background:#eff6ff;padding:6px 10px;border-radius:6px;display:inline-block;">
              ⚡ Catalyst: ${escapeHtml(s.catalyst)}
            </div>` : ''}
          </div>
        </td>
      </tr>
    `;
  }).join('');

  const watchpointRows = parsed.watchpoints.map(w => `
    <li style="margin-bottom:6px;"><strong>${escapeHtml(w.date)}:</strong> ${escapeHtml(w.event)}</li>
  `).join('');

  return `<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Stock Intelligence</title></head>
<body style="margin:0;padding:0;background:#f8fafc;-webkit-font-smoothing:antialiased;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:680px;width:100%;background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 4px 20px rgba(0,0,0,0.06);border:1px solid #e2e8f0;">

        <!-- Header -->
        <tr>
          <td style="background: linear-gradient(135deg, #0f172a 0%, #1e293b 100%); padding: 28px 24px; color:#ffffff;">
            <table width="100%" cellpadding="0" cellspacing="0" role="presentation">
              <tr>
                <td>
                  <h1 style="margin:0;font:800 24px/1.2 ${FONT};color:#ffffff;letter-spacing:-0.5px;">Stock Intelligence</h1>
                  <div style="margin-top:4px;font:500 13px/1.2 ${FONT};color:#94a3b8;">${escapeHtml(reportDate)}</div>
                </td>
                <td align="right">
                  <a href="https://groww.in/stocks/" target="_blank" style="display:inline-block;padding:8px 14px;border-radius:8px;background:#10b981;color:#ffffff;font:700 12px/1 ${FONT};text-decoration:none;">Open Groww ↗</a>
                </td>
              </tr>
            </table>
          </td>
        </tr>

        <!-- Market Pulse -->
        <tr>
          <td style="padding:16px 16px 8px;">
            <div style="background:#f0fdf4;border-radius:12px;padding:14px;border:1px solid #bbf7d0;">
              <div style="font:800 10px/1 ${FONT};color:#166534;letter-spacing:1px;text-transform:uppercase;margin-bottom:4px;">MARKET SUMMARY</div>
              <div style="font:400 13.5px/1.6 ${FONT};color:#14532d;">${escapeHtml(marketPulse)}</div>
            </div>
          </td>
        </tr>

        <!-- Decision Counts -->
        <tr>
          <td style="padding:8px 16px;">
            <table width="100%" cellpadding="0" cellspacing="0" role="presentation">
              <tr>
                <td width="33%" style="padding-right:4px;">
                  <div style="background:#ecfdf5;border:1px solid #a7f3d0;border-radius:10px;padding:10px 4px;text-align:center;">
                    <div style="font:800 9px/1 ${FONT};color:#047857;">BUY</div>
                    <div style="font:900 18px/1.2 ${FONT};color:#059669;margin-top:2px;">${buyCount}</div>
                  </div>
                </td>
                <td width="33%" style="padding:0 2px;">
                  <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:10px;padding:10px 4px;text-align:center;">
                    <div style="font:800 9px/1 ${FONT};color:#b45309;">HOLD / WAIT</div>
                    <div style="font:900 18px/1.2 ${FONT};color:#d97706;margin-top:2px;">${holdCount}</div>
                  </div>
                </td>
                <td width="34%" style="padding-left:4px;">
                  <div style="background:#fff1f2;border:1px solid #fecdd3;border-radius:10px;padding:10px 4px;text-align:center;">
                    <div style="font:800 9px/1 ${FONT};color:#be123c;">SELL</div>
                    <div style="font:900 18px/1.2 ${FONT};color:#e11d48;margin-top:2px;">${sellCount}</div>
                  </div>
                </td>
              </tr>
            </table>
          </td>
        </tr>

        <!-- Table Summary -->
        <tr>
          <td style="padding:12px 16px 8px;">
            <div style="border-radius:12px;border:1px solid #e2e8f0;overflow:hidden;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                <thead>
                  <tr style="background:#eff6ff;border-bottom:1px solid #dbeafe;">
                    <th align="left" style="padding:8px 12px;font:700 10px/1 ${FONT};color:#2563eb;text-transform:uppercase;">TICKER</th>
                    <th align="left" style="padding:8px 6px;font:700 10px/1 ${FONT};color:#2563eb;text-transform:uppercase;">PRICE / 1D</th>
                    <th align="right" style="padding:8px 12px;font:700 10px/1 ${FONT};color:#2563eb;text-transform:uppercase;">CALL</th>
                  </tr>
                </thead>
                <tbody>${summaryTableRows}</tbody>
              </table>
            </div>
          </td>
        </tr>

        <!-- Detailed Cards -->
        <tr><td style="padding:12px 16px 4px;">
          <div style="font:800 10px/1 ${FONT};color:#64748b;letter-spacing:1px;text-transform:uppercase;">DETAILED ANALYSIS</div>
        </td></tr>
        ${detailedCards}

        <!-- Watchpoints -->
        ${watchpointRows ? `
        <tr>
          <td style="padding:12px 16px 16px;">
            <div style="background:#eff6ff;border-radius:12px;padding:14px;border:1px solid #dbeafe;">
              <div style="font:800 10px/1 ${FONT};color:#1d4ed8;letter-spacing:1px;text-transform:uppercase;margin-bottom:6px;">📅 UPCOMING WATCHPOINTS</div>
              <ul style="margin:0;padding-left:18px;font:500 12.5px/1.5 ${FONT};color:#1e3a8a;">
                ${watchpointRows}
              </ul>
            </div>
          </td>
        </tr>` : ''}

        <!-- Footer -->
        <tr><td style="padding:12px 16px;background:#f8fafc;border-top:1px solid #f1f5f9;text-align:center;font:500 11px/1.5 ${FONT};color:#94a3b8;">Not investment advice · Personal research note</td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

module.exports = { buildGeminiPrompt, generateReport, renderHtml };
