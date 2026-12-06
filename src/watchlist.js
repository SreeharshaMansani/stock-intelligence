'use strict';
const { ObjectId } = require('mongodb');
const { getConfigDb } = require('./mongoClient');
const { verifyIndianTicker } = require('./indianApi');
const OWNER_ID = 'owner';
const MAX_STOCKS = 50;
const text = value => typeof value === 'string' ? value.trim() : '';
const watchlistError = (code, message) => Object.assign(new Error(message), { code });
// Keep ObjectId report IDs stable while distinguishing legacy strings with the same text.
const HEX_ID = /^[a-f0-9]{24}$/i;
const STRING_ID_PREFIX = 'string:';
function encodeUserId(id) {
  if (id instanceof ObjectId) return id.toHexString();
  if (typeof id !== 'string') throw new Error('[Watchlist] Unsupported account ID type.');
  return HEX_ID.test(id) || id.startsWith(STRING_ID_PREFIX) ? STRING_ID_PREFIX + id : id;
}
const accountId = userId => userId.startsWith(STRING_ID_PREFIX) ? userId.slice(STRING_ID_PREFIX.length)
  : HEX_ID.test(userId) ? new ObjectId(userId) : userId;

function normalizeEmail(value) {
  const email = text(value).toLowerCase();
  return email.length <= 254 && /^[^\s\u0000-\u001f\u007f<>@,;]+@[^\s\u0000-\u001f\u007f<>@,;]+\.[^\s\u0000-\u001f\u007f<>@,;]+$/.test(email) ? email : null;
}

function normalizeTicker(value) {
  const ticker = text(value).toUpperCase().replace(/\.NSE$/, '.NS').replace(/\.BSE$/, '.BO');
  return ticker.length <= 40 && /^[A-Z0-9][A-Z0-9.&^=_-]*$/.test(ticker) ? ticker : null;
}

function canonicalStocks(rows) {
  // An older client could save both aliases for one BSE holding. Keep the
  // canonical row when both exist, and preserve all metadata on other rows.
  const canonical = new Set(rows.map(row => text(row?.ticker).toUpperCase()).filter(ticker => ticker.endsWith('.BO')));
  return rows.filter(row => !/\.BSE$/i.test(text(row?.ticker)) || !canonical.has(normalizeTicker(row.ticker)));
}

function normalizeCompanies(rows) {
  const seen = new Set();
  return rows.map(row => {
    const stock = normalizeTicker(row?.ticker);
    if (!stock || seen.has(stock)) {
      throw new Error('[Watchlist] Invalid or duplicate ticker in MongoDB user_watchlists.');
    }
    seen.add(stock);
    return { stock, simple: text(row.simple),
      aliases: Array.isArray(row.aliases) ? [...new Set(row.aliases.map(text).filter(Boolean))] : [] };
  });
}

function userFromRow(row) {
  if (!row) return null;
  const email = normalizeEmail(row.email);
  if (!email || typeof row.active !== 'boolean' || !Array.isArray(row.stocks)) {
    throw new Error('[Watchlist] Invalid user record in MongoDB user_watchlists.');
  }
  return { userId: encodeUserId(row._id), email, active: row.active, companies: normalizeCompanies(canonicalStocks(row.stocks)) };
}

async function loadUserWatchlist(userId, { getDb = getConfigDb } = {}) {
  if (typeof userId !== 'string' || !userId || userId.trim() !== userId) {
    throw new Error('[Watchlist] A valid user ID is required.');
  }

  let row;
  try {
    const db = await getDb();
    row = await db.collection('user_watchlists').findOne({ _id: accountId(userId) }, {
      projection: { email: 1, active: 1, stocks: 1 },
    });
  } catch {
    throw watchlistError('WATCHLIST_READ_FAILED', '[Watchlist] Could not read MongoDB user_watchlists; check database settings and access.');
  }
  return userFromRow(row);
}

async function loadOwnerWatchlist() {
  const user = await loadUserWatchlist(text(process.env.OWNER_USER_ID) || OWNER_ID);
  if (!user) throw watchlistError('OWNER_NOT_FOUND', 'Owner watchlist not found. Sign in at /watchlist and set OWNER_USER_ID to your account’s MongoDB _id.');
  return user;
}

async function listActiveUserIds() {
  const db = await getConfigDb();
  const rows = await db.collection('user_watchlists').find({ active: true, _id: { $type: ['string', 'objectId'] } },
    { projection: { _id: 1 } }).sort({ _id: 1 }).toArray();
  return rows.map(row => encodeUserId(row._id));
}

async function loadActiveRecipient(userId) {
  let row;
  try {
    const db = await getConfigDb();
    row = await db.collection('user_watchlists').findOne({ _id: accountId(userId), active: true, 'stocks.0': { $exists: true } },
      { projection: { email: 1 } });
  } catch {
    throw watchlistError('WATCHLIST_READ_FAILED', '[Watchlist] Could not confirm the current delivery address.');
  }
  if (!row) return null;
  const email = normalizeEmail(row.email);
  if (!email) throw watchlistError('INVALID_EMAIL', '[Watchlist] Invalid delivery address in MongoDB user_watchlists.');
  return email;
}

async function editWatchlist(userId, action, value, companyName, { env = process.env, verifyTicker = verifyIndianTicker } = {}) {
  const _id = accountId(userId);
  if (action === 'pause' || action === 'resume') {
    const collection = (await getConfigDb()).collection('user_watchlists');
    const row = await collection.findOneAndUpdate({ _id }, { $set: { active: action === 'resume' } },
      { returnDocument: 'after' });
    return userFromRow(row);
  }
  if (action !== 'add' && action !== 'remove') throw watchlistError('INVALID_ACTION', 'Invalid watchlist action.');
  const ticker = normalizeTicker(value);
  if (!ticker || (action === 'add' && !/\.(NS|BO)$/.test(ticker))) {
    throw watchlistError('INVALID_TICKER', 'Enter an NSE ticker like RELIANCE.NS or a BSE scrip code like 500325.BO.');
  }
  const simple = action === 'add' ? text(companyName) : '';
  if (simple.length > 120 || /[\u0000-\u001f\u007f]/.test(simple)) {
    throw watchlistError('INVALID_COMPANY_NAME', 'Enter a company or fund name of up to 120 characters.');
  }

  const collection = (await getConfigDb()).collection('user_watchlists');
  let verified = false;
  // Compare the previously read stock array so simultaneous edits cannot lose a change.
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await collection.findOne({ _id });
    const user = userFromRow(row);
    if (!user) return null;
    const current = canonicalStocks(row.stocks);
    const index = user.companies.findIndex(company => company.stock === ticker);
    if (action === 'remove' && index < 0) return user;
    if (action === 'add' && index >= 0 && (!simple || simple === user.companies[index].simple)) return user;
    if (action === 'add' && index < 0 && current.length >= MAX_STOCKS) {
      throw watchlistError('WATCHLIST_FULL', `A watchlist can contain up to ${MAX_STOCKS} stocks.`);
    }
    if (action === 'add' && index < 0 && !verified) {
      if (!await verifyTicker(ticker, { env })) {
        const exchange = ticker.endsWith('.BO') ? 'BSE' : 'NSE';
        throw watchlistError('TICKER_NOT_VERIFIED', `IndianAPI could not verify ${ticker} on ${exchange}. Check the ticker and exchange.`);
      }
      verified = true;
    }
    let stocks;
    if (action === 'remove') stocks = current.filter((_, i) => i !== index);
    else if (index >= 0) stocks = current.map((stock, i) => i === index ? { ...stock, simple } : stock);
    else stocks = [...current, simple ? { ticker, simple } : { ticker }];
    const saved = await collection.findOneAndUpdate({ _id, stocks: row.stocks }, { $set: { stocks } },
      { returnDocument: 'after' });
    if (saved) return userFromRow(saved);
  }
  throw watchlistError('EDIT_CONFLICT', 'The watchlist changed. Try again.');
}

module.exports = { normalizeEmail, encodeUserId, loadUserWatchlist, loadOwnerWatchlist, listActiveUserIds, loadActiveRecipient, editWatchlist };
