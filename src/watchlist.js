'use strict';

const { getDb } = require('./mongoClient');
const { getExposuresMap } = require('./exposures');


async function buildStockUniverse() {
  const db = await getDb();
  const docs = await db.collection('stocks_config')
    .find({ active: true })
    .toArray();

  if (docs.length === 0) {
    throw new Error('[Watchlist] No active stocks found in MongoDB stocks_config collection.');
  }

  const expMap = await getExposuresMap();

  const universe = docs.map(doc => {
    const ticker = (doc.ticker || '').trim();
    const exposures = expMap[ticker] || [];

    return {
      stock: ticker,
      simple: doc.simple || '',
      query: doc.query || '',
      aliases: Array.isArray(doc.aliases) ? doc.aliases : [],
      sector_summary: doc.sector_summary || '',
      exposures,
      exposure_source: exposures.length > 0 ? 'mongodb' : 'empty',
      _system_status_sheet: 'ok',
    };
  });

  console.log(`[Watchlist] Loaded ${universe.length} active stock(s) from MongoDB.`);
  return universe;
}

module.exports = { buildStockUniverse };
