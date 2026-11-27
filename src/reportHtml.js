'use strict';
const { describeTrading, describePriceDate } = require('./trading');
const FONT = 'Arial,Helvetica,sans-serif';
const WRAP = 'word-wrap:break-word;overflow-wrap:anywhere;word-break:break-word;';
const LABEL = `font:700 11px/1.4 ${FONT};letter-spacing:0.8px;`;
const esc = value => String(value ?? '').replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const colors = {
  RISING: { bg: '#ecfdf5', fg: '#047857', bar: '#10b981', border: '#a7f3d0' },
  MIXED: { bg: '#eff6ff', fg: '#1d4ed8', bar: '#60a5fa', border: '#bfdbfe' },
  UNAVAILABLE: { bg: '#fffbeb', fg: '#92400e', bar: '#f59e0b', border: '#fde68a' },
  FALLING: { bg: '#fff1f2', fg: '#be123c', bar: '#f43f5e', border: '#fecdd3' },
};
const stockUrl = ticker => `https://groww.in/search?q=${encodeURIComponent(String(ticker).replace(/\.(NS|BO)$/i, ''))}`;
function badge(direction) {
  const st = colors[direction] || colors.UNAVAILABLE;
  return `<span style="display:inline-block;padding:4px 10px;border-radius:20px;font:700 11px/1.4 ${FONT};color:${st.fg};background:${st.bg};border:1px solid ${st.border};${WRAP}">${esc(direction)}</span>`;
}
function change(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return `${value > 0 ? '+' : ''}${value}%`;
}
function changeHtml(value, label) {
  const rendered = change(value);
  const color = value > 0 ? '#047857' : value < 0 ? '#be123c' : '#64748b';
  return `<span style="display:inline-block;margin-right:12px;"><span style="color:#64748b;">${label}</span> <span style="font-weight:700;color:${color};">${rendered}</span></span>`;
}
function renderReportHtml(stocks, reviews, reportDate, changes = []) {
  const partial = reviews.some(review => review.accepted === false);
  const humanDate = /^\d{4}-\d{2}-\d{2}$/.test(String(reportDate))
    ? new Date(`${reportDate}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
    : String(reportDate);
  const counts = Object.entries(colors).map(([direction, st], index) => `<td width="25%" style="padding:${index === 0 ? '0 3px 0 0' : index === 3 ? '0 0 0 3px' : '0 3px'};">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="table-layout:fixed;background:${st.bg};border:1px solid ${st.border};border-radius:10px;"><tr><td align="center" style="padding:10px 2px;">
      <div style="font:700 11px/1.3 ${FONT};color:${st.fg};">${direction}</div>
      <div style="margin-top:3px;font:700 22px/1.2 ${FONT};color:${st.fg};">${stocks.filter(stock => describeTrading(stock.trading || {}) === direction).length}</div>
    </td></tr></table>
  </td>`).join('');
  const summaryRows = stocks.map(stock => {
    const direction = describeTrading(stock.trading || {});
    const daily = stock.trading?.daily_change_pct;
    const color = daily > 0 ? '#047857' : daily < 0 ? '#be123c' : '#64748b';
    return `<tr><td width="44%" valign="middle" style="padding:10px 9px;${WRAP}"><a href="${stockUrl(stock.stock)}" target="_blank" style="display:block;font:700 13px/1.4 ${FONT};color:#0f172a;text-decoration:none;${WRAP}">${esc(stock.stock)}</a></td><td width="30%" valign="middle" style="padding:10px 3px;font:400 13px/1.4 ${FONT};color:${color};${WRAP}">${change(daily)}</td><td width="26%" align="right" valign="middle" style="padding:10px 8px 10px 1px;">${badge(direction)}</td></tr>`;
  }).join('');
  const cards = stocks.map((stock, index) => {
    const review = reviews[index] || {};
    const trading = stock.trading || {};
    const direction = describeTrading(trading);
    const st = colors[direction] || colors.UNAVAILABLE;
    const price = typeof trading.price === 'number' ? `₹${trading.price.toLocaleString('en-IN')}` : 'N/A';
    return `<tr><td class="content-pad" style="padding:6px 16px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="table-layout:fixed;background:#ffffff;border:1px solid #e2e8f0;border-left:4px solid ${st.bar};border-radius:14px;"><tr><td style="padding:16px 14px;${WRAP}">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="table-layout:fixed;"><tr>
          <td valign="top" style="padding-right:8px;font:400 14px/1.6 ${FONT};color:#64748b;${WRAP}"><a href="${stockUrl(stock.stock)}" target="_blank" style="margin-right:8px;font:700 18px/1.4 ${FONT};color:#0f172a;text-decoration:none;${WRAP}">${esc(stock.stock)}</a> <span>${esc(price)}</span> <span style="font:400 12px/1.6 ${FONT};">${changeHtml(trading.daily_change_pct, '1D')}${changeHtml(trading.five_session_change_pct, '5D')}</span></td>
          <td width="125" align="right" valign="top"><div style="font:400 11px/1.4 ${FONT};color:#64748b;margin-bottom:4px;">Price direction</div>${badge(direction)}</td>
        </tr></table>
        <div style="margin-top:6px;font:400 14px/1.5 ${FONT};color:#526176;${WRAP}">${esc(stock.full_name || stock.stock)}</div>
        <div style="margin-top:4px;font:400 12px/1.5 ${FONT};color:#64748b;${WRAP}">${esc(describePriceDate(trading))}</div>
        ${review.finalCorrection ? '<p style="color:#92400e;font-weight:700;">Final writer correction (passed evidence checks, no second review).</p>'
          : review.accepted === false ? '<p style="color:#92400e;font-weight:700;">AI review: NOT ACCEPTED — analysis omitted.</p>' : ''}
        <p style="margin:10px 0 0;font:400 15px/1.6 ${FONT};color:#334155;${WRAP}"><strong>Review:</strong> ${esc(review.review || 'Insufficient verified information.')}</p>
        <p style="margin:13px 0 0;font:400 14px/1.6 ${FONT};color:#334155;${WRAP}"><strong>Company news:</strong> ${esc(review.news || 'Insufficient verified information.')}</p>
        <p style="margin:10px 0 0;font:400 14px/1.6 ${FONT};color:#334155;${WRAP}"><strong>Catalysts:</strong> ${esc(review.catalysts || 'None verified.')}</p>
        <p style="margin:10px 0 0;font:400 14px/1.6 ${FONT};color:#334155;${WRAP}"><strong>Watch out for:</strong> ${esc(review.watch_out_for || 'None verified.')}</p>
      </td></tr></table>
    </td></tr>`;
  }).join('');
  const events = stocks.flatMap(stock => (stock.upcoming_events || []).map(event => ({ ...event, ticker: stock.stock })))
    .sort((a, b) => a.date.localeCompare(b.date));
  const upcoming = events.length
    ? `<ul style="margin:0;padding-left:20px;">${events.map(event =>
      `<li><strong>${esc(event.date)} · ${esc(event.ticker)}</strong> ${esc(event.label)}</li>`).join('')}</ul>`
    : 'No confirmed upcoming company dates.';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>Stock Intelligence · ${esc(reportDate)}</title>
<style>body,table,td,a{-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;}table,td{mso-table-lspace:0pt;mso-table-rspace:0pt;}a:focus-visible{outline:2px solid #2563eb;outline-offset:3px;}@media only screen and (max-width:400px){.outer-pad{padding:8px 4px!important;}.content-pad{padding-left:10px!important;padding-right:10px!important;}.header-pad{padding:20px 18px!important;}}</style></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:${FONT};">
  <div style="display:none;font-size:1px;color:#f1f5f9;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;">${stocks.length} stocks: recent trading and company reviews.</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;"><tr><td class="outer-pad" align="center" style="padding:24px 8px;">
  <!--[if mso]><table role="presentation" width="640" cellpadding="0" cellspacing="0"><tr><td><![endif]-->
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;max-width:640px;table-layout:fixed;background:#ffffff;border:1px solid #dbe4f0;border-radius:22px;overflow:hidden;">
    <tr><td class="header-pad" align="center" style="padding:26px 20px 15px;background-color:#f8fafc;background-image:linear-gradient(#f1f5f9,#ffffff);border-radius:21px 21px 0 0;border-bottom:1px solid #f1f5f9;${WRAP}">
      <div style="font:700 11px/1.5 ${FONT};letter-spacing:1.8px;color:#2563eb;margin-bottom:8px;">DAILY MARKET BRIEF</div>
      <h1 style="margin:0;font:700 26px/1.25 ${FONT};color:#0f172a;letter-spacing:-0.8px;">Stock Intelligence</h1>
      ${partial ? '<p style="color:#92400e;font-weight:700;">PARTIAL REPORT — some company analyses lack reviewer approval.</p>' : ''}
      <div style="margin-top:8px;font:400 13px/1.5 ${FONT};color:#64748b;">${esc(humanDate)}</div>
      <table role="presentation" cellpadding="0" cellspacing="0" align="center" style="margin:14px auto 4px;"><tr><td align="center" bgcolor="#047857" style="background:#047857;border-radius:9px;"><a href="https://groww.in/stocks/" target="_blank" style="display:inline-block;padding:12px 20px;border:1px solid #047857;border-radius:9px;font:700 14px/1.5 ${FONT};color:#ffffff;text-decoration:none;">Open Groww App &#8599;</a></td></tr></table>
    </td></tr>
    <tr><td class="content-pad" style="padding:8px 16px 8px;"><h2 style="margin:0 0 9px;${LABEL}color:#526176;">RECENT PRICE DIRECTION</h2><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="table-layout:fixed;"><tr>${counts}</tr></table></td></tr>
    <tr><td class="content-pad" style="padding:9px 16px 10px;"><h2 style="margin:0 0 9px;${LABEL}color:#526176;">HOLDINGS AT A GLANCE</h2><table width="100%" cellpadding="0" cellspacing="0" style="table-layout:fixed;border:1px solid #dbe5f0;border-radius:14px;overflow:hidden;"><thead><tr style="background:#eff6ff;"><th width="44%" align="left" style="padding:10px 9px;${LABEL}color:#1d4ed8;">TICKER</th><th width="30%" align="left" style="padding:10px 3px;${LABEL}color:#1d4ed8;">1D CHANGE</th><th width="26%" align="right" style="padding:10px 8px 10px 1px;${LABEL}color:#1d4ed8;">PRICE DIRECTION</th></tr></thead><tbody>${summaryRows}</tbody></table></td></tr>
    <tr><td class="content-pad" style="padding:10px 16px 4px;"><h2 style="margin:0;${LABEL}color:#526176;">DETAILED STOCK ANALYSIS</h2></td></tr>
    ${cards}
    ${changes.length ? `<tr><td class="content-pad" style="padding:12px 16px;font:400 14px/1.6 ${FONT};color:#334155;${WRAP}">
      <h2 style="margin:0 0 8px;${LABEL}color:#526176;">What changed since the last report</h2>
      <ul style="margin:0;padding-left:20px;">${changes.map(change => `<li>${esc(change)}</li>`).join('')}</ul>
    </td></tr>` : ''}
    <tr><td class="content-pad" style="padding:12px 16px;font:400 14px/1.6 ${FONT};color:#334155;${WRAP}">
      <h2 style="margin:0 0 8px;${LABEL}color:#526176;">Upcoming Events</h2>${upcoming}
    </td></tr>
    <tr><td style="height:10px;"></td></tr>
    <tr><td style="padding:14px 16px;background:#f8fafc;border-top:1px solid #e2e8f0;text-align:center;font:400 12px/1.5 ${FONT};color:#64748b;${WRAP}">Not investment advice · Personal research note</td></tr>
  </table><!--[if mso]></td></tr></table><![endif]-->
  </td></tr></table>
</body></html>`;
}
module.exports = { renderReportHtml };
