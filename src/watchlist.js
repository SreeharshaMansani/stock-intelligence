'use strict';

const { getDb } = require('./mongoClient');


async function buildStockUniverse() {
  const db = await getDb();
  const docs = await db.collection('stocks_config')
    .find({ active: true })
    .toArray();

  if (docs.length === 0) {
    throw new Error('[Watchlist] No active stocks found in MongoDB stocks_config collection.');
  }

  const universe = docs.map(doc => {
    const ticker = (doc.ticker || '').trim();

    return {
      stock: ticker,
      simple: doc.simple || '',
      query: doc.query || '',
      aliases: Array.isArray(doc.aliases) ? doc.aliases : [],
    };
  });

  console.log(`[Watchlist] Loaded ${universe.length} active stock(s) from MongoDB.`);
  return universe;
}

module.exports = { buildStockUniverse };
