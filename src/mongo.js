'use strict';

const { getDb } = require('./mongoClient');


async function saveDailyDataToMongo(data) {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.log('[MongoDB] MONGODB_URI not configured. Skipping remote MongoDB write.');
    return;
  }

  try {
    const db = await getDb();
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
    const dbName = process.env.MONGODB_DB_NAME || 'stock_intelligence';
    console.log(`[MongoDB] ✓ Successfully stored daily document (ID: ${result.insertedId}) in ${dbName}.${collectionName}`);
  } catch (err) {
    console.error(`[MongoDB] ✗ Failed to store document to MongoDB:`, err.message);
  }
}

module.exports = { saveDailyDataToMongo };
