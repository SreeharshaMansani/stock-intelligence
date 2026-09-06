'use strict';

const { getReportsDb } = require('./mongoClient');


async function saveDailyDataToMongo(data) {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.log('[MongoDB] MONGODB_URI not configured. Skipping remote MongoDB write.');
    return { ok: false, error: 'MONGODB_URI is not configured' };
  }

  try {
    const db = await getReportsDb();
    const collectionName = process.env.MONGODB_COLLECTION || 'daily_reports';
    const collection = db.collection(collectionName);

    const document = {
      run_date: data.runDate || new Date().toISOString().split('T')[0],
      created_at: new Date(),
      stock_count: (data.stocks || []).length,
      stocks: data.stocks || [],
      macro: data.macro || {},
      report: data.reportText || '',
      tickers: data.tickers || []
    };

    const result = await collection.insertOne(document);
    const dbName = db.databaseName;
    console.log(`[MongoDB] ✓ Successfully stored daily document (ID: ${result.insertedId}) in ${dbName}.${collectionName}`);
    return { ok: true, insertedId: result.insertedId };
  } catch (err) {
    console.error(`[MongoDB] ✗ Failed to store document to MongoDB:`, err.message);
    return { ok: false, error: err.message };
  }
}

module.exports = { saveDailyDataToMongo };
