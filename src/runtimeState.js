'use strict';
const { createHash } = require('node:crypto');
const { getReportsDb } = require('./mongoClient');
const stateError = () => Object.assign(new Error('Durable pipeline state is unavailable; provider work stopped'), { code: 'STATE_UNAVAILABLE' });
async function durable(operation) {
  try { return await operation(); } catch { throw stateError(); }
}

function stableHash(value) {
  const canonical = input => Array.isArray(input) ? input.map(canonical) : input && typeof input === 'object'
    ? Object.fromEntries(Object.keys(input).sort().map(key => [key, canonical(input[key])])) : input;
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

function createMemoryStateStore({ now = Date.now } = {}) {
  const entries = new Map();
  const read = key => {
    const entry = entries.get(key);
    if (!entry || entry.expiresAt <= now()) { entries.delete(key); return null; }
    return structuredClone(entry.value);
  };
  return {
    async get(key) { return read(key); },
    async set(key, value, ttlMs) { entries.set(key, { value: structuredClone(value), expiresAt: now() + ttlMs }); },
    async claim(key, owner, ttlMs) {
      if (read(key)) return false;
      entries.set(key, { value: { owner }, expiresAt: now() + ttlMs });
      return true;
    },
    async release(key, owner) { if (read(key)?.owner === owner) entries.delete(key); },
  };
}

async function createMongoStateStore({ db, now = Date.now } = {}) {
  const database = db || await durable(getReportsDb);
  const collection = database.collection('pipeline_state');
  const counters = database.collection('pipeline_counters');
  await durable(() => collection.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 }));
  return {
    async get(key) {
      // TTL cleanup is asynchronous, so expired entries must also be excluded on reads.
      const entry = await durable(() => collection.findOne({ _id: key, expires_at: { $gt: new Date(now()) } }));
      return entry?.value ?? null;
    },
    async set(key, value, ttlMs, { countReviewerHandoff = false } = {}) {
      const write = session => collection.updateOne({ _id: key }, { $set: {
        value, updated_at: new Date(now()), expires_at: new Date(now() + ttlMs),
      } }, { upsert: true, session });
      if (!countReviewerHandoff) return durable(() => write());
      await durable(() => database.client.withSession(session => session.withTransaction(async () => {
        await write(session);
        await counters.updateOne({ _id: 'reviewer_rejections_to_writer' }, { $inc: { count: 1 } }, { upsert: true, session });
      })));
    },
    async claim(key, owner, ttlMs) {
      try {
        await collection.updateOne({ _id: key, expires_at: { $lte: new Date(now()) } }, { $set: {
          value: { owner }, expires_at: new Date(now() + ttlMs),
        } }, { upsert: true });
        return true;
      } catch (error) {
        if (error.code === 11000) return false;
        throw stateError();
      }
    },
    async release(key, owner) { await durable(() => collection.deleteOne({ _id: key, 'value.owner': owner })); },
  };
}

module.exports = { stableHash, createMemoryStateStore, createMongoStateStore };
