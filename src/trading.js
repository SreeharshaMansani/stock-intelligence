'use strict';

function describeTrading(data = {}) {
  if (data.price == null || data.daily_change_pct == null || data.five_session_change_pct == null) return 'UNAVAILABLE';
  if (data.daily_change_pct > 0 && data.five_session_change_pct > 0) return 'RISING';
  if (data.daily_change_pct < 0 && data.five_session_change_pct < 0) return 'FALLING';
  return 'MIXED';
}

function describePriceDate(data = {}) {
  if (!Number.isFinite(data.price) || data.price <= 0) return 'Price unavailable.';
  if (data.session_status === 'QUOTE_TIMESTAMP_UNVERIFIED') return 'Provider quote; date and time unverified.';
  if (typeof data.session === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.session)) return `Price session: ${data.session} (latest available).`;
  return 'Price date and time unavailable.';
}

module.exports = { describeTrading, describePriceDate };
