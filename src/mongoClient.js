'use strict';
const { MongoClient } = require('mongodb');
let client, connecting;
async function getClient() {
  if (!client) {
    if (!connecting) {
      if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is required in .env');
      const next = new MongoClient(process.env.MONGODB_URI, { tls: true,
        connectTimeoutMS: 15000, serverSelectionTimeoutMS: 15000, socketTimeoutMS: 30000 });
      connecting = next.connect().then(() => { client = next; return next; })
        .catch(async error => { await next.close().catch(() => {}); throw error; })
        .finally(() => { connecting = null; });
    }
    await connecting;
  }
  return client;
}
async function getReportsDb() {
  return (await getClient()).db(process.env.MONGODB_REPORTS_DB_NAME || process.env.MONGODB_DB_NAME || 'stock_intelligence_reports');
}
async function getConfigDb() {
  return (await getClient()).db(process.env.MONGODB_DATA_DB_NAME || process.env.MONGODB_DB_NAME || 'stock_intelligence_data');
}
async function closeClient() {
  if (client) { const current = client; client = null; await current.close(); }
}
module.exports = { getReportsDb, getConfigDb, closeClient };
