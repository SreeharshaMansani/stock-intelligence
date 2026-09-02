'use strict';

const { getDb } = require('./mongoClient');

let _configCache = null;

async function loadConfig() {
  if (_configCache) return _configCache;

  const db = await getDb();
  const docs = await db.collection('app_config').find({}).toArray();

  _configCache = new Map();
  for (const doc of docs) {
    if (doc.key && doc.value !== undefined) {
      _configCache.set(doc.key, doc.value);
    }
  }

  console.log(`[Config] Loaded ${_configCache.size} config entries from MongoDB.`);
  return _configCache;
}


function getConfig(key, defaultValue) {
  if (!_configCache) {
    throw new Error('[Config] loadConfig() must be called before getConfig().');
  }
  return _configCache.get(key) ?? defaultValue;
}


function requireConfig(key) {
  const val = getConfig(key);
  if (!val) {
    throw new Error(`[Config] Required config key "${key}" not found in MongoDB app_config.`);
  }
  return val;
}

function clearConfigCache() {
  _configCache = null;
}

module.exports = { loadConfig, getConfig, requireConfig, clearConfigCache };
