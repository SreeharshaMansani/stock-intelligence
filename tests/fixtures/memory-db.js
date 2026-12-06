'use strict';
const { isDeepStrictEqual } = require('node:util');
const { ObjectId } = require('mongodb');

function copy(value) {
  if (value instanceof ObjectId) return new ObjectId(value.toHexString());
  if (Array.isArray(value)) return value.map(copy);
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copy(item)]));
  }
  return structuredClone(value);
}
const idKey = id => id instanceof ObjectId ? 'oid:' + id.toHexString() : 'id:' + id;
const get = (row, path) => path.split('.').reduce((value, key) => value?.[key], row);
const duplicate = () => Object.assign(new Error('Duplicate key'), { code: 11000 });

function matches(row, filter) {
  return Object.entries(filter).every(([path, expected]) => {
    const value = get(row, path);
    if (expected instanceof ObjectId) return value instanceof ObjectId && expected.equals(value);
    if (!expected || typeof expected !== 'object' || Array.isArray(expected) || expected instanceof Date) {
      return isDeepStrictEqual(value, expected);
    }
    return Object.entries(expected).every(([op, target]) => {
      switch (op) {
        case '$eq': return isDeepStrictEqual(value, target);
        case '$gt': return value > target;
        case '$lt': return value < target;
        case '$lte': return value <= target;
        case '$not': return !target.test(value);
        case '$exists': return (value !== undefined) === target;
        case '$type': return [target].flat().includes(value instanceof ObjectId ? 'objectId' : typeof value);
        default: throw new Error('Unsupported test filter: ' + op);
      }
    });
  });
}

function select(row, projection) {
  if (!row || !projection) return row ? copy(row) : null;
  const selected = Object.fromEntries(Object.entries(projection)
    .filter(([key, include]) => include && Object.hasOwn(row, key))
    .map(([key]) => [key, row[key]]));
  if (projection._id !== 0) selected._id = row._id;
  return copy(selected);
}

function memoryDb() {
  const collections = new Map();
  return {
    collection(name) {
      if (collections.has(name)) return collections.get(name);
      const rows = new Map();
      const indexes = [];
      const find = filter => [...rows.values()].find(row => matches(row, filter));
      function store(row, originalId) {
        if (row._id === undefined) row._id = new ObjectId();
        const key = idKey(row._id);
        const originalKey = idKey(originalId);
        if (rows.has(key) && key !== originalKey) throw duplicate();
        for (const { keys, options } of indexes) {
          const fields = Object.keys(keys);
          if (options.unique && (!options.sparse || fields.some(key => get(row, key) !== undefined)) &&
              [...rows.values()].some(other => idKey(other._id) !== originalKey &&
              fields.every(key => isDeepStrictEqual(get(row, key), get(other, key))))) throw duplicate();
        }
        rows.set(key, copy(row));
      }
      function update(filter, changes, upsert) {
        const before = find(filter);
        if (!before && !upsert) return {};
        const after = before ? copy(before) : Object.fromEntries(Object.entries(filter)
          .filter(([, value]) => value === null || typeof value !== 'object'));
        if (!before) Object.assign(after, changes.$setOnInsert);
        Object.assign(after, changes.$set);
        for (const [key, increment] of Object.entries(changes.$inc || {})) after[key] = (after[key] || 0) + increment;
        store(after, before?._id);
        return { before, after };
      }
      const collection = {
        indexes,
        async createIndex(keys, options) { indexes.push({ keys, options }); },
        async insertOne(row) { store(row); return { insertedId: row._id }; },
        async findOne(filter, { projection, sort } = {}) {
          if (!sort) return select(find(filter), projection);
          const candidates = [...rows.values()].filter(row => matches(row, filter));
          candidates.sort((a, b) => {
            for (const [field, direction] of Object.entries(sort)) {
              if (a[field] < b[field]) return -direction;
              if (a[field] > b[field]) return direction;
            }
            return 0;
          });
          return select(candidates[0], projection);
        },
        find(filter, { projection, collation, limit } = {}) {
          const found = [...rows.values()].filter(row => matches(collation?.strength === 2
            ? { ...row, email: row.email?.toLowerCase() } : row, filter)).slice(0, limit);
          const cursor = {
            sort({ _id }) {
              found.sort((a, b) => _id * (a._id < b._id ? -1 : a._id > b._id ? 1 : 0));
              return cursor;
            },
            async toArray() { return found.map(row => select(row, projection)); },
          };
          return cursor;
        },
        async updateOne(filter, changes, { upsert } = {}) {
          const { before, after } = update(filter, changes, upsert);
          return { matchedCount: before ? 1 : 0, upsertedCount: after && !before ? 1 : 0 };
        },
        async findOneAndUpdate(filter, changes, { upsert, returnDocument } = {}) {
          const { before, after } = update(filter, changes, upsert);
          return select(returnDocument === 'after' ? after : before);
        },
        async deleteOne(filter) {
          const row = find(filter);
          return { deletedCount: row && rows.delete(idKey(row._id)) ? 1 : 0 };
        },
      };
      collections.set(name, collection);
      return collection;
    },
  };
}

module.exports = { memoryDb };
