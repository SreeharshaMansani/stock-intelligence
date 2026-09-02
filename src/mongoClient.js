'use strict';

const { MongoClient } = require('mongodb');

let _client = null;
let _db = null;


async function getClient() {
  if (_client) return _client;

  const uri = process.env.MONGODB_URI;
  if (!uri) {
    throw new Error('[MongoDB] MONGODB_URI is not set in .env. Cannot connect.');
  }

  _client = new MongoClient(uri, {
    tls: true,
    connectTimeoutMS: 15000,
    serverSelectionTimeoutMS: 15000,
  });

  await _client.connect();
  console.log('[MongoDB] Connected to cluster.');
  return _client;
}

async function getDb() {
  if (_db) return _db;

  const client = await getClient();
  const dbName = process.env.MONGODB_DB_NAME || 'stock_intelligence';
  _db = client.db(dbName);
  return _db;
}


async function closeClient() {
  if (_client) {
    await _client.close().catch(() => { });
    _client = null;
    _db = null;
    console.log('[MongoDB] Connection closed.');
  }
}

module.exports = { getClient, getDb, closeClient };
