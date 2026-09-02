'use strict';
/**
 * mongo.js — Store daily stock intelligence data directly to MongoDB.
 * Pure write-only helper (does not read/fetch).
 */

const { MongoClient } = require('mongodb');

/**
 * Saves a daily document containing all stock rows and report data to MongoDB.
 * @param {Object} data 
 * @param {string} data.runDate
 * @param {Array<Object>} data.stocks
 * @param {string} [data.reportText]
 * @param {Object} [data.macro]
 * @param {Array<string>} [data.tickers]
 */
async function saveDailyDataToMongo(data) {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.log('[MongoDB] MONGODB_URI not configured. Skipping remote MongoDB write.');
    return;
  }

  const dbName = process.env.MONGODB_DB_NAME || 'stock_intelligence';
  const collectionName = process.env.MONGODB_COLLECTION || 'daily_reports';

  let client;
  try {
    client = new MongoClient(uri);
    await client.connect();

    const db = client.db(dbName);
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
    console.log(`[MongoDB] ✓ Successfully stored daily document (ID: ${result.insertedId}) in ${dbName}.${collectionName}`);
  } catch (err) {
    console.error(`[MongoDB] ✗ Failed to store document to MongoDB:`, err.message);
  } finally {
    if (client) {
      await client.close();
    }
  }
}

module.exports = { saveDailyDataToMongo };
