'use strict';

// Keep timestamp-aligned bars: missing observations must not extend the window.
function tradingContext(chart) {
  const meta = chart?.meta || {};
  const quote = chart?.indicators?.quote?.[0] || {};
  const num = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
  const bars = (chart?.timestamp || []).map((time, i) => ({
    time, open: num(quote.open?.[i]), high: num(quote.high?.[i]),
    low: num(quote.low?.[i]), close: num(quote.close?.[i]), volume: num(quote.volume?.[i]),
  })).filter(bar => Number.isFinite(bar.time) && bar.time <= Date.now() / 1000).slice(-6);
  const latest = bars.at(-1);
  const previous = bars.slice(0, -1);
  const completeWindow = bars.length === 6;
  const change = (current, base) => current != null && base > 0
    ? Number(((current / base - 1) * 100).toFixed(2)) : null;
  const full = key => completeWindow && previous.every(bar => bar[key] != null);
  const avgVolume = full('volume') ? previous.reduce((sum, bar) => sum + bar.volume, 0) / 5 : null;
  const regularEnd = meta.currentTradingPeriod?.regular?.end;
  return {
    source: 'Yahoo Finance daily OHLCV',
    session: latest ? new Date(latest.time * 1000).toLocaleDateString('en-CA', { timeZone: meta.exchangeTimezoneName || 'Asia/Kolkata' }) : null,
    session_status: latest && regularEnd && Date.now() / 1000 < regularEnd && latest.time >= meta.currentTradingPeriod.regular.start ? 'IN_PROGRESS' : 'LATEST_AVAILABLE',
    bars,
    price: latest?.close ?? null,
    daily_change_pct: change(latest?.close, previous.at(-1)?.close),
    five_session_change_pct: completeWindow ? change(latest?.close, previous[0]?.close) : null,
    session_high: latest?.high ?? null,
    session_low: latest?.low ?? null,
    prior_five_high: full('high') ? Math.max(...previous.map(bar => bar.high)) : null,
    prior_five_low: full('low') ? Math.min(...previous.map(bar => bar.low)) : null,
    session_volume: latest?.volume ?? null,
    prior_five_average_volume: avgVolume,
    volume_vs_prior_five_average: latest?.volume != null && avgVolume > 0 ? Number((latest.volume / avgVolume).toFixed(2)) : null,
  };
}

function describeTrading(data = {}) {
  if (data.price == null || data.daily_change_pct == null || data.five_session_change_pct == null) return 'UNAVAILABLE';
  if (data.daily_change_pct > 0 && data.five_session_change_pct > 0) return 'STRENGTHENING';
  if (data.daily_change_pct < 0 && data.five_session_change_pct < 0) return 'WEAKENING';
  return 'MIXED';
}

module.exports = { tradingContext, describeTrading };
