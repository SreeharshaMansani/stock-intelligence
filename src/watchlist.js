'use strict';
const { getConfigDb } = require('./mongoClient');
const text = value => typeof value === 'string' ? value.trim() : '';

async function buildStockUniverse({ getDb = getConfigDb } = {}) {
  let rows;
  try {
    rows = await (await getDb()).collection('stocks_config').find({ active: true }, {
      projection: { _id: 0, ticker: 1, simple: 1, query: 1, aliases: 1 },
    }).toArray();
  } catch {
    throw new Error('[Watchlist] Could not read MongoDB stocks_config; check database settings and access.');
  }
  if (!rows.length) throw new Error('[Watchlist] No active companies in MongoDB stocks_config.');
  const seen = new Set();
  const companies = rows.map(row => {
    const stock = text(row.ticker).toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9.&^=_-]*$/.test(stock) || seen.has(stock)) {
      throw new Error('[Watchlist] Invalid or duplicate active ticker in MongoDB stocks_config.');
    }
    seen.add(stock);
    return { stock, simple: text(row.simple), query: text(row.query),
      aliases: Array.isArray(row.aliases) ? [...new Set(row.aliases.map(text).filter(Boolean))] : [] };
  });
  console.log(`[Watchlist] Loaded ${companies.length} active companies from MongoDB.`);
  return companies;
}

module.exports = { buildStockUniverse };
