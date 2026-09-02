'use strict';
// Exposure terms reader from MongoDB exposures collection

const { getDb } = require('./mongoClient');


async function getExposuresMap() {
  const db = await getDb();
  const docs = await db.collection('exposures').find({}).toArray();

  const map = {};
  for (const doc of docs) {
    const ticker = (doc.ticker || '').trim();
    const term = (doc.exposure_term || '').trim();
    if (!ticker || !term) continue;
    if (!map[ticker]) map[ticker] = [];
    map[ticker].push(term);
  }

  return map;
}

module.exports = { getExposuresMap };
