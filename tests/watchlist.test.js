'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildStockUniverse } = require('../src/watchlist');

function source(rows) {
  return async () => ({
    collection(name) {
      assert.equal(name, 'stocks_config');
      return { find(filter, options) {
        assert.deepEqual(filter, { active: true });
        assert.deepEqual(options.projection, { _id: 0, ticker: 1, simple: 1, query: 1, aliases: 1 });
        return { toArray: async () => rows.filter(row => row.active === true) };
      } };
    },
  });
}

test('each run reads the current active companies from MongoDB', async () => {
  const rows = [
    { ticker: 'ONE.NS', simple: 'One', active: true },
    { ticker: 'TWO.NS', active: false },
    { ticker: 'THREE.NS', active: 'true' },
    { ticker: 'FOUR.NS' },
  ];
  const getDb = source(rows);
  assert.deepEqual(await buildStockUniverse({ getDb }), [{ stock: 'ONE.NS', simple: 'One', query: '', aliases: [] }]);
  rows.splice(0, rows.length, { ticker: 'FIVE.NS', active: true });
  assert.equal((await buildStockUniverse({ getDb }))[0].stock, 'FIVE.NS');
});

test('company lookup names and aliases are normalized without importing database metadata', async () => {
  const getDb = source([{ ticker: ' demo.ns ', simple: ' Demo Ltd ', query: ' Demo news ',
    aliases: [' Demo ', '', 'Demo', 'Demo Limited', null, 7], active: true, _id: 'private-metadata' }]);
  assert.deepEqual(await buildStockUniverse({ getDb }), [{
    stock: 'DEMO.NS', simple: 'Demo Ltd', query: 'Demo news', aliases: ['Demo', 'Demo Limited'],
  }]);
});

test('empty or inactive watchlists fail before data collection', async () => {
  for (const rows of [[], [{ ticker: 'DEMO.NS', active: false }]]) {
    await assert.rejects(buildStockUniverse({ getDb: source(rows) }), /No active companies/);
  }
});

test('invalid tickers and duplicates after normalization are rejected', async () => {
  for (const ticker of ['', 'INVALID TICKER', null, 123]) {
    await assert.rejects(buildStockUniverse({ getDb: source([{ ticker, active: true }]) }), /Invalid or duplicate/);
  }
  await assert.rejects(buildStockUniverse({ getDb: source([
    { ticker: 'DEMO.NS', active: true }, { ticker: ' demo.ns ', active: true },
  ]) }), /Invalid or duplicate/);
});

test('connection and query failures do not expose MongoDB error details', async () => {
  const fail = () => { throw new Error('private-connection-details'); };
  for (const getDb of [fail, async () => ({ collection: () => ({ find: () => ({ toArray: fail }) }) })]) {
    await assert.rejects(buildStockUniverse({ getDb }), error => {
      assert.match(error.message, /Could not read MongoDB stocks_config/);
      assert.ok(!error.message.includes('private-connection-details')); return true;
    });
  }
});
