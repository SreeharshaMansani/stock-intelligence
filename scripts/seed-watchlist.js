'use strict';
// Seed stock watchlist, exposure terms, and runtime config into MongoDB

require('dotenv').config();
const { getDb, closeClient } = require('../src/mongoClient');

const STOCKS = [
  {
    ticker: 'TATASTEEL.NS',
    simple: 'Tata Steel',
    query: 'Tata Steel stock',
    aliases: ['tata steel', 'tatasteel'],
    sector_summary: 'Metals & Mining',
    active: true
  },
  {
    ticker: 'VEDL.NS',
    simple: 'Vedanta',
    query: 'Vedanta stock',
    aliases: ['vedanta', 'vedl'],
    sector_summary: 'Diversified Metals & Mining',
    active: true
  },
  {
    ticker: 'NATIONALUM.NS',
    simple: 'NALCO',
    query: 'National Aluminium NALCO stock',
    aliases: ['nalco', 'national aluminium'],
    sector_summary: 'Aluminium & Base Metals',
    active: true
  },
  {
    ticker: 'HINDALCO.NS',
    simple: 'Hindalco',
    query: 'Hindalco Industries stock',
    aliases: ['hindalco', 'novelis'],
    sector_summary: 'Aluminium & Copper',
    active: true
  },
  {
    ticker: 'JSWSTEEL.NS',
    simple: 'JSW Steel',
    query: 'JSW Steel stock',
    aliases: ['jsw steel', 'jswsteel'],
    sector_summary: 'Steel & Infrastructure',
    active: true
  }
];

const EXPOSURES = [
  { ticker: 'TATASTEEL.NS', exposure_term: 'Iron ore prices' },
  { ticker: 'TATASTEEL.NS', exposure_term: 'China steel demand' },
  { ticker: 'VEDL.NS', exposure_term: 'Zinc and aluminium prices' },
  { ticker: 'VEDL.NS', exposure_term: 'Vedanta demerger updates' },
  { ticker: 'NATIONALUM.NS', exposure_term: 'LME aluminium prices' },
  { ticker: 'NATIONALUM.NS', exposure_term: 'Alumina refinery capacity' },
  { ticker: 'HINDALCO.NS', exposure_term: 'Novelis beverage can demand' },
  { ticker: 'JSWSTEEL.NS', exposure_term: 'Domestic steel consumption' }
];

async function seed() {
  console.log('Seeding MongoDB initial stock intelligence configuration...');
  const db = await getDb();

  // 1. Seed Stocks
  for (const stock of STOCKS) {
    await db.collection('stocks_config').updateOne(
      { ticker: stock.ticker },
      { $set: stock },
      { upsert: true }
    );
    console.log(`  ✓ Seeded stock: ${stock.ticker} (${stock.simple})`);
  }

  // 2. Seed Exposures
  for (const exp of EXPOSURES) {
    await db.collection('exposures').updateOne(
      { ticker: exp.ticker, exposure_term: exp.exposure_term },
      { $set: exp },
      { upsert: true }
    );
    console.log(`  ✓ Seeded exposure: ${exp.ticker} → ${exp.exposure_term}`);
  }

  // 3. Seed initial app_config from current .env (if present)
  const configKeys = [
    'LLM_API_KEY', 'LLM_BASE_URL', 'LLM_MODEL',
    'LLM_FALLBACK_1_API_KEY', 'LLM_FALLBACK_1_BASE_URL', 'LLM_FALLBACK_1_MODEL',
    'LLM_FALLBACK_2_API_KEY', 'LLM_FALLBACK_2_BASE_URL', 'LLM_FALLBACK_2_MODEL',
    'RESEND_API_KEY', 'RESEND_FROM_EMAIL', 'REPORT_TO',
    'TAVILY_API_KEY'
  ];

  for (const key of configKeys) {
    const val = process.env[key];
    if (val && val.trim() !== '') {
      await db.collection('app_config').updateOne(
        { key },
        { $set: { key, value: val.trim() } },
        { upsert: true }
      );
      console.log(`  ✓ Seeded config key: ${key}`);
    }
  }

  console.log('\nSeeding completed successfully!');
  await closeClient();
}

seed().catch(err => {
  console.error('Seeding failed:', err.message);
  process.exit(1);
});
