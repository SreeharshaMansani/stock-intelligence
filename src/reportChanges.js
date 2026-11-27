'use strict';
const { describeTrading } = require('./trading');

function comparisonSnapshot(stocks) {
  return stocks.map(stock => {
    const trading = stock.trading || {};
    return {
      ticker: stock.stock,
      session: trading.session || null,
      price: Number.isFinite(trading.price) && trading.price > 0 ? trading.price : null,
      direction: describeTrading(trading),
      events: (stock.upcoming_events || []).map(({ date, label }) => ({ date, label })),
    };
  });
}

function compareReports(current, previous) {
  if (!previous) return ['No previous report available.'];
  const hasSnapshot = Array.isArray(previous.comparison_snapshot);
  if (!hasSnapshot && !Array.isArray(previous.tickers)) return ['The previous report has no comparable data.'];
  const baseline = new Map((hasSnapshot ? previous.comparison_snapshot : previous.tickers.map(ticker => ({ ticker })))
    .map(row => [row.ticker, row]));
  const currentTickers = new Set(current.map(row => row.ticker));
  const changes = [];
  for (const row of current) {
    const old = baseline.get(row.ticker);
    if (!old) {
      changes.push(`${row.ticker} added to the report.`);
      continue;
    }
    if (old.session && row.session > old.session) {
      if (old.direction && old.direction !== 'UNAVAILABLE' && row.direction !== 'UNAVAILABLE' && old.direction !== row.direction) {
        changes.push(`${row.ticker} price direction changed from ${old.direction.toLowerCase()} to ${row.direction.toLowerCase()}.`);
      }
      if (Number.isFinite(old.price) && old.price > 0 && row.price !== null && old.price !== row.price) {
        const percent = ((row.price - old.price) / old.price) * 100;
        changes.push(`${row.ticker} price moved from ₹${old.price.toLocaleString('en-IN')} to ₹${row.price.toLocaleString('en-IN')} (${percent > 0 ? '+' : ''}${percent.toFixed(2)}%).`);
      }
    }
    if (Array.isArray(old.events)) {
      for (const event of row.events) {
        if (!old.events.some(item => item.date === event.date && item.label === event.label)) {
          changes.push(`${row.ticker} has a new or updated confirmed event: ${event.label}. See Upcoming Events for the date.`);
        }
      }
    }
  }
  for (const ticker of baseline.keys()) {
    if (!currentTickers.has(ticker)) changes.push(`${ticker} removed from the report.`);
  }
  if (!hasSnapshot) changes.push('Only ticker coverage could be compared with the previous report.');
  return changes.length ? changes : ['No changes found in comparable prices, directions, confirmed events, or ticker coverage.'];
}

module.exports = { comparisonSnapshot, compareReports };
