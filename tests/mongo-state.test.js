'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createMongoStateStore, createMemoryStateStore } = require('../src/runtimeState');
const { saveDailyDataToMongo, claimDelivery, updateDelivery } = require('../src/mongo');

// Model the MongoDB operators used by the repository, including _id uniqueness.
// Real database connectivity is intentionally outside the offline test suite.
function database() {
  const collections = new Map();
  return { collection(name) {
    if (collections.has(name)) return collections.get(name);
    const rows = new Map();
    const matches = (row, query) => row && Object.entries(query).every(([path, value]) => {
      const actual = path.split('.').reduce((object, key) => object?.[key], row);
      if (value && typeof value === 'object' && '$gt' in value) return actual > value.$gt;
      if (value && typeof value === 'object' && '$lte' in value) return actual <= value.$lte;
      return actual === value;
    });
    const collection = {
      async createIndex(keys, options) { assert.deepEqual(keys, { expires_at: 1 }); assert.equal(options.expireAfterSeconds, 0); },
      async findOne(query) { const row = rows.get(query._id); return matches(row, query) ? structuredClone(row) : null; },
      async updateOne(query, update, options = {}) {
        let row = rows.get(query._id), inserted = false;
        if (!matches(row, query)) {
          if (!options.upsert) return { matchedCount: 0 };
          if (row) throw Object.assign(new Error('duplicate key'), { code: 11000 });
          row = { _id: query._id }; inserted = true;
        }
        if (inserted) Object.assign(row, structuredClone(update.$setOnInsert || {}));
        Object.assign(row, structuredClone(update.$set || {})); rows.set(row._id, row);
        return { matchedCount: inserted ? 0 : 1 };
      },
      async findOneAndUpdate(query, update, options) {
        assert.equal(options.returnDocument, 'after'); assert.equal(options.includeResultMetadata, false);
        if (!(await collection.updateOne(query, update)).matchedCount) return null;
        return collection.findOne({ _id: query._id });
      },
      async deleteOne(query) { if (matches(rows.get(query._id), query)) rows.delete(query._id); },
    };
    collections.set(name, collection); return collection;
  } };
}

test('state expires on reads before TTL cleanup and only the lease owner may release it', async () => {
  for (const create of [createMemoryStateStore, createMongoStateStore]) {
    let time = 1000;
    const state = await create({ db: database(), now: () => time });
    await state.set('cached', { price: 100 }, 100);
    assert.equal((await state.get('cached')).price, 100);
    time = 1100; assert.equal(await state.get('cached'), null);
    assert.equal(await state.claim('lease', 'worker-a', 100), true);
    assert.equal(await state.claim('lease', 'worker-b', 100), false);
    await state.release('lease', 'worker-b');
    assert.equal(await state.claim('lease', 'worker-b', 100), false);
    time = 1200; assert.equal(await state.claim('lease', 'worker-b', 100), true);
    await state.release('lease', 'worker-a');
    assert.equal((await state.get('lease')).owner, 'worker-b');
    await state.release('lease', 'worker-b'); assert.equal(await state.get('lease'), null);
  }
});

test('durable state failures are sanitized and cannot become cache misses', async () => {
  const db = { collection: () => ({ createIndex: async () => {}, findOne: async () => { throw new Error('secret-connection-string'); } }) };
  const state = await createMongoStateStore({ db });
  await assert.rejects(state.get('x'), error => {
    assert.equal(error.code, 'STATE_UNAVAILABLE'); assert.ok(!error.message.includes('secret')); return true;
  });
});

const report = { reportId: 'stable-analysis-id', runDate: '2026-11-15', stocks: [], reportText: 'original report',
  reportHtml: '<p>original report</p>', reviews: [], reportJson: { companies: [] }, reviewHistory: [],
  tickers: [], delivery: { status: 'PENDING' }, validation: { reviewerApproved: true } };

test('approved storage and delivery claims remain idempotent across retries', async () => {
  const db = database();
  const first = await saveDailyDataToMongo(report, { db }); assert.equal(first.ok, true);
  const claims = await Promise.all([claimDelivery(report.reportId, { db }), claimDelivery(report.reportId, { db })]);
  assert.equal(claims.filter(value => value.claimed).length, 1);
  await updateDelivery(report.reportId, { status: 'SENT', messageId: 'mail-1' }, { db });
  const repeated = await saveDailyDataToMongo({ ...report, reportHtml: '<p>replacement</p>' }, { db });
  assert.equal(repeated.insertedId, first.insertedId);
  assert.equal(repeated.delivery.status, 'SENT');
  assert.equal(repeated.message.html, report.reportHtml);
  assert.equal((await claimDelivery(report.reportId, { db })).claimed, false);
  await assert.rejects(updateDelivery(report.reportId, { status: 'UNKNOWN' }, { db }));
});

test('disabled delivery may be enabled once; uncertain delivery and unapproved reports stay blocked', async () => {
  const db = database();
  await saveDailyDataToMongo({ ...report, delivery: { status: 'DISABLED' } }, { db });
  const enabled = await saveDailyDataToMongo(report, { db }); assert.equal(enabled.delivery.status, 'PENDING');
  await claimDelivery(report.reportId, { db });
  await updateDelivery(report.reportId, { status: 'UNKNOWN' }, { db });
  await saveDailyDataToMongo(report, { db });
  assert.equal((await claimDelivery(report.reportId, { db })).claimed, false);
  const denied = await saveDailyDataToMongo({ ...report, reportId: 'unapproved', validation: { reviewerApproved: false } }, { db });
  assert.equal(denied.ok, false);
});
