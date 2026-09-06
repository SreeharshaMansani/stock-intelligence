'use strict';
// Import local Excel watchlists into stocks_config only.

const path = require('node:path');
const ExcelJS = require('exceljs');
const { getDataDb, closeClient } = require('../src/mongoClient');

const FIELDS = ['ticker', 'simple', 'query', 'aliases', 'sector_summary', 'active'];
const DEFAULT_FILE = path.resolve(__dirname, '../data/watchlist.xlsx');

function cellValue(cell) {
  const value = cell.value;
  if (value == null) return '';
  if (typeof value !== 'object') return value;
  if (Array.isArray(value.richText)) return value.richText.map(part => part.text).join('');
  throw new Error(`Cell ${cell.address}: use plain values, not formulas, dates, or errors`);
}

function textValue(cell) {
  const value = cellValue(cell);
  if (value === '') return '';
  if (typeof value !== 'string') throw new Error(`Cell ${cell.address}: expected text`);
  return value.trim();
}

function activeValue(cell) {
  const value = String(cellValue(cell)).trim().toLowerCase();
  if (['true', 'yes', '1'].includes(value)) return true;
  if (['false', 'no', '0'].includes(value)) return false;
  throw new Error(`Cell ${cell.address}: active must be TRUE or FALSE (also accepts YES/NO or 1/0)`);
}

async function readWatchlists(files) {
  const stocks = [];
  const seen = new Map();
  const errors = [];

  for (const file of files) {
    const filename = path.resolve(file);
    if (path.extname(filename).toLowerCase() !== '.xlsx') {
      errors.push(`${filename}: expected an .xlsx workbook`);
      continue;
    }
    try {
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.readFile(filename);
      const sheet = workbook.worksheets[0];
      if (!sheet) throw new Error('Workbook has no worksheets');

      const columns = new Map();
      sheet.getRow(1).eachCell((cell, column) => {
        const name = textValue(cell).toLowerCase();
        if (!name) return;
        if (!FIELDS.includes(name)) throw new Error(`Unknown column "${name}"`);
        if (columns.has(name)) throw new Error(`Duplicate column "${name}"`);
        columns.set(name, column);
      });
      for (const required of ['ticker', 'active']) {
        if (!columns.has(required)) throw new Error(`Missing required column "${required}" in row 1`);
      }

      let rowCount = 0;
      sheet.eachRow((row, number) => {
        if (number === 1) return;
        let hasData = false;
        row.eachCell(cell => {
          if (cell.value != null && String(cell.value).trim() !== '') hasData = true;
        });
        if (!hasData) return;
        rowCount++;
        const location = `${filename}, row ${number}`;
        try {
          row.eachCell((cell, column) => {
            if (!Array.from(columns.values()).includes(column) && cell.value != null && String(cell.value).trim() !== '') {
              throw new Error(`Cell ${cell.address}: data has no column header`);
            }
          });
          const stock = {};
          for (const [name, column] of columns) {
            const cell = row.getCell(column);
            stock[name] = name === 'active' ? activeValue(cell) : textValue(cell);
          }
          stock.ticker = stock.ticker.toUpperCase();
          if (!/^[A-Z0-9][A-Z0-9.&^=_-]*$/.test(stock.ticker)) {
            throw new Error('ticker must be a nonempty symbol without spaces, e.g. TATASTEEL.NS');
          }
          if (seen.has(stock.ticker)) throw new Error(`Duplicate ticker ${stock.ticker}; first seen at ${seen.get(stock.ticker)}`);
          seen.set(stock.ticker, location);
          if (stock.aliases !== undefined) {
            stock.aliases = [...new Set(stock.aliases.split(',').map(alias => alias.trim()).filter(Boolean))];
          }
          stocks.push(stock);
        } catch (err) {
          errors.push(`${location}: ${err.message}`);
        }
      });
      if (rowCount === 0) throw new Error('No stock rows found; fill in the template before importing');
    } catch (err) {
      errors.push(`${filename}: ${err.message}`);
    }
  }

  if (errors.length) throw new Error(`Excel validation failed. No database changes made.\n${errors.join('\n')}`);
  if (!stocks.length) throw new Error('No stocks to import');
  return stocks;
}

async function importStocks(db, stocks) {
  const defaults = { simple: '', query: '', aliases: [], sector_summary: '' };
  const operations = stocks.map(stock => {
    const onInsert = Object.fromEntries(Object.entries(defaults).filter(([key]) => !(key in stock)));
    const update = { $set: stock };
    if (Object.keys(onInsert).length) update.$setOnInsert = onInsert;
    return { updateOne: { filter: { ticker: stock.ticker }, update, upsert: true } };
  });
  return db.collection('stocks_config').bulkWrite(operations, { ordered: true });
}

async function main(args = process.argv.slice(2)) {
  if (args.includes('--help')) {
    console.log('Usage: npm run seed -- [file.xlsx ...] [--dry-run]');
    console.log('Default file: data/watchlist.xlsx. Required columns: ticker, active.');
    return;
  }
  const unknown = args.find(arg => arg.startsWith('--') && arg !== '--dry-run');
  if (unknown) throw new Error(`Unknown option: ${unknown}`);
  const dryRun = args.includes('--dry-run');
  const files = args.filter(arg => arg !== '--dry-run');
  const stocks = await readWatchlists(files.length ? files : [DEFAULT_FILE]);
  const active = stocks.filter(stock => stock.active).length;
  console.log(`Validated ${stocks.length} stocks: ${active} active, ${stocks.length - active} inactive.`);

  if (dryRun) {
    console.log(JSON.stringify(stocks, null, 2));
    console.log('Preview only. MongoDB was not contacted.');
    return;
  }

  require('dotenv').config();
  try {
    const db = await getDataDb();
    const result = await importStocks(db, stocks);
    console.log(`Import complete: ${result.upsertedCount} inserted, ${result.modifiedCount} updated, ${result.matchedCount - result.modifiedCount} unchanged.`);
    console.log('Stocks absent from Excel, exposures, and app_config were left unchanged.');
  } finally {
    await closeClient();
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error('Import failed:', err.message);
    process.exitCode = 1;
  });
}

module.exports = { readWatchlists, importStocks, main };
