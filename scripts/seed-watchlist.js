'use strict';
// Seed stock watchlist, exposure terms, and runtime config into MongoDB

require('dotenv').config();
const { getDataDb, closeClient } = require('../src/mongoClient');

const STOCKS = [
  {
    ticker: 'VEDL.NS',
    simple: 'vedanta',
    query: '("vedanta" OR "Anil Agarwal") -sensex -nifty -wrap',
    aliases: ['vedanta', 'vedl', 'anil agarwal', 'hindustan zinc'],
    sector_summary: 'Diversified natural resources: zinc/aluminum/copper mining, oil & gas, power',
    active: true
  },
  {
    ticker: 'HINDCOPPER.NS',
    simple: 'hindustan copper',
    query: '("hindustan copper" OR "HINDCOPPER") -sensex -nifty',
    aliases: ['hindustan copper', 'hindcopper'],
    sector_summary: 'Mining: copper ore, smelting, refining',
    active: true
  },
  {
    ticker: 'TATASILV.NS',
    simple: 'tata silver',
    query: '("tata silver" OR "TATASILV") -sensex -nifty',
    aliases: ['tata silver', 'tatasilv'],
    sector_summary: 'Metals/Mining: silver',
    active: true
  },
  {
    ticker: 'RPPOWER.NS',
    simple: 'rp power',
    query: '("rp power" OR "RPPOWER") -sensex -nifty',
    aliases: ['rp power', 'rppower'],
    sector_summary: 'Power: generation and distribution',
    active: true
  },
  {
    ticker: 'OLAELEC.NS',
    simple: 'ola electric',
    query: '("ola electric" OR "OLAELEC" OR "Bhavish Aggarwal") -sensex -nifty',
    aliases: ['ola electric', 'olaelec', 'bhavish aggarwal'],
    sector_summary: 'Automotive: electric vehicles, two-wheelers',
    active: true
  },
  {
    ticker: 'JPPOWER.NS',
    simple: 'jaiprakash power',
    query: '("jaiprakash power" OR "JPPOWER" OR "jaypee power") -sensex -nifty',
    aliases: ['jaiprakash power', 'jppower', 'jaypee power'],
    sector_summary: 'Power: hydro and thermal power generation',
    active: true
  },
  {
    ticker: 'FILATEX.NS',
    simple: 'filatex india',
    query: '("filatex india" OR "FILATEX") -sensex -nifty',
    aliases: ['filatex india', 'filatex'],
    sector_summary: 'Textile: manufacturing polyester filament yarn and chips',
    active: true
  },
  {
    ticker: 'SHAKTIPR.NS',
    simple: 'shakti press',
    query: '("shakti press" OR "SHAKTIPR") -sensex -nifty',
    aliases: ['shakti press', 'shaktipr'],
    sector_summary: 'Media/Packaging: multi-color offset printing and packaging',
    active: true
  }
];

const EXPOSURES = [
  { ticker: 'VEDL.NS', exposure_term: 'Zinc and aluminium prices' },
  { ticker: 'VEDL.NS', exposure_term: 'Vedanta demerger updates' },
  { ticker: 'HINDCOPPER.NS', exposure_term: 'Copper ore smelting margins' },
  { ticker: 'TATASILV.NS', exposure_term: 'Silver commodity prices' },
  { ticker: 'RPPOWER.NS', exposure_term: 'Power tariff regulations' },
  { ticker: 'OLAELEC.NS', exposure_term: 'EV subsidy & battery costs' },
  { ticker: 'JPPOWER.NS', exposure_term: 'Hydro power generation load' },
  { ticker: 'FILATEX.NS', exposure_term: 'Polyester yarn demand' },
  { ticker: 'SHAKTIPR.NS', exposure_term: 'Packaging raw material costs' }
];

async function seed() {
  console.log('Seeding MongoDB initial stock intelligence configuration...');
  const db = await getDataDb();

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
