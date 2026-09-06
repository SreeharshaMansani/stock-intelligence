'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ExcelJS = require('exceljs');
const { readWatchlists, importStocks } = require('../scripts/seed-watchlist');

async function workbook(t, rows) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'stock-seed-test-'));
  t.after(async () => {
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('stock-seed-test-'));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const book = new ExcelJS.Workbook();
  book.addWorksheet('Stocks').addRows(rows);
  const filename = path.join(directory, 'watchlist.xlsx');
  await book.xlsx.writeFile(filename);
  return filename;
}

test('reads Excel booleans, normalized tickers, aliases, and blank optional fields', async t => {
  const file = await workbook(t, [
    [' TICKER ', 'active', 'simple', 'query', 'aliases', 'sector_summary'],
    [' tatasteel.ns ', true, 'Tata Steel', '', 'tata steel, tatasteel, tata steel', 'Steel'],
    [],
    ['DEMO.NS', 'FALSE', '', '', '', ''],
  ]);
  const stocks = await readWatchlists([file]);
  assert.equal(stocks.length, 2);
  assert.equal(stocks[0].ticker, 'TATASTEEL.NS');
  assert.equal(stocks[0].active, true);
  assert.deepEqual(stocks[0].aliases, ['tata steel', 'tatasteel']);
  assert.equal(stocks[1].active, false);
  assert.deepEqual(stocks[1].aliases, []);
  assert.equal(stocks[1].simple, '');
});

test('rejects invalid data before import, with actionable errors', async t => {
  for (const [rows, expected] of [
    [[['ticker'], ['DEMO.NS']], /Missing required column "active"/],
    [[['ticker', 'active'], ['DEMO.NS', '']], /row 2.*active must/],
    [[['ticker', 'active'], ['bad ticker', true]], /row 2.*ticker must/],
    [[['ticker', 'active'], ['DEMO.NS', true], ['demo.ns', false]], /Duplicate ticker DEMO.NS/],
    [[['ticker', 'active', 'typo'], ['DEMO.NS', true, 'x']], /Unknown column/],
    [[['ticker', 'active']], /No stock rows/],
    [[['ticker', 'active'], ['DEMO.NS', { formula: '1=1', result: true }]], /use plain values/],
    [[['ticker', 'active'], ['DEMO.NS', true, 'unlabelled']], /no column header/],
  ]) {
    const file = await workbook(t, rows);
    await assert.rejects(readWatchlists([file]), expected);
  }
});

test('validates all files together and rejects duplicates across workbooks', async t => {
  const a = await workbook(t, [['ticker', 'active'], ['FIRST.NS', 1]]);
  const b = await workbook(t, [['ticker', 'active'], ['SECOND.NS', 'no']]);
  assert.equal((await readWatchlists([a, b])).length, 2);
  await assert.rejects(readWatchlists([a, a]), /Duplicate ticker FIRST.NS/);
  await assert.rejects(readWatchlists([a, 'missing.xlsx']), /No database changes made/);
  await assert.rejects(readWatchlists(['old.xls']), /expected an .xlsx/);
});

test('dry-run previews valid Excel without loading credentials or contacting MongoDB', async t => {
  const file = await workbook(t, [['ticker', 'active'], ['DEMO.NS', true]]);
  const output = [];
  const context = {
    module: { exports: {} },
    __dirname: path.resolve(__dirname, '../scripts'),
    console: { log: message => output.push(message) },
    require(name) {
      if (name === '../src/mongoClient') return {
        getDataDb() { assert.fail('Dry-run contacted MongoDB'); },
        closeClient() { assert.fail('Dry-run opened a database connection'); },
      };
      if (name === 'dotenv') assert.fail('Dry-run loaded credentials');
      return require(name);
    },
  };
  vm.runInNewContext(await fs.readFile(path.resolve(__dirname, '../scripts/seed-watchlist.js'), 'utf8'), context);
  await context.module.exports.main([file, '--dry-run']);
  assert.ok(output.some(line => line.includes('DEMO.NS')));
  assert.ok(output.some(line => line.includes('MongoDB was not contacted')));
});

test('upserts only listed stocks; preserves omitted fields and other collections', async () => {
  const existing = new Map([
    ['KEEP.NS', { ticker: 'KEEP.NS', active: true, simple: 'Keep', aliases: ['keep'] }],
    ['OFF.NS', { ticker: 'OFF.NS', active: false, simple: 'Old', query: 'Existing query' }],
    ['ABSENT.NS', { ticker: 'ABSENT.NS', active: true }],
  ]);
  const db = { collection(name) {
    assert.equal(name, 'stocks_config');
    return { async bulkWrite(operations) {
      for (const operation of operations) {
        assert.deepEqual(Object.keys(operation), ['updateOne']);
        const { filter, update, upsert } = operation.updateOne;
        assert.equal(upsert, true);
        const stock = existing.get(filter.ticker) || { ...update.$setOnInsert };
        existing.set(filter.ticker, { ...stock, ...update.$set });
      }
      return { upsertedCount: 1, matchedCount: 2, modifiedCount: 2 };
    } };
  } };
  await importStocks(db, [
    { ticker: 'KEEP.NS', active: false },
    { ticker: 'OFF.NS', active: true, simple: '' },
    { ticker: 'NEW.NS', active: true },
  ]);
  assert.deepEqual(existing.get('KEEP.NS'), { ticker: 'KEEP.NS', active: false, simple: 'Keep', aliases: ['keep'] });
  assert.equal(existing.get('OFF.NS').active, true);
  assert.equal(existing.get('OFF.NS').simple, '');
  assert.equal(existing.get('OFF.NS').query, 'Existing query');
  assert.deepEqual(existing.get('ABSENT.NS'), { ticker: 'ABSENT.NS', active: true });
  assert.deepEqual(existing.get('NEW.NS'), { ticker: 'NEW.NS', active: true, simple: '', query: '', aliases: [], sector_summary: '' });
});
