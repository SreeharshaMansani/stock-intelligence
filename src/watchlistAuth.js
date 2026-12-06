'use strict';
const { createHash, randomBytes } = require('node:crypto');
const { getConfigDb } = require('./mongoClient');
const { normalizeEmail, encodeUserId } = require('./watchlist');

const SESSION_SECONDS = 24 * 60 * 60;
const SESSION_VERSION = 3; // Require Google sign-in for older sessions.
const TOKEN = /^[a-f0-9]{64}$/;
const hash = value => createHash('sha256').update(value).digest('hex');
const authError = (code, message) => Object.assign(new Error(message), { code });

async function accountForEmail(users, email) {
  // Existing addresses may predate lowercase storage. Never choose between two owners.
  const matches = await users.find({ email }, { collation: { locale: 'en', strength: 2 }, limit: 2 }).toArray();
  if (matches.length > 1 || (matches.length && normalizeEmail(matches[0].email) !== email)) {
    throw authError('ACCOUNT_CONFLICT', 'Multiple records match this address. Contact support.');
  }
  return matches[0];
}

function createWatchlistAuth({ now = Date.now } = {}) {
  let setup, googleIndex;
  function collections() {
    if (!setup) {
      setup = getConfigDb().then(async db => {
        const auth = db.collection('watchlist_auth');
        const users = db.collection('user_watchlists');
        await auth.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 });
        await users.createIndex({ email: 1 }, { unique: true });
        return { auth, users };
      }).catch(error => { setup = null; throw error; });
    }
    return setup;
  }

  async function signInWithGoogle({ subject, email }) {
    if (!email?.endsWith('@gmail.com') || !subject) throw authError('GOOGLE_EMAIL_UNSUPPORTED', 'Use Gmail.');
    const { auth, users } = await collections();
    if (!googleIndex) {
      googleIndex = users.createIndex({ google_sub: 1 }, { unique: true, sparse: true })
        .catch(error => { googleIndex = null; throw error; });
    }
    await googleIndex;

    const identity = { google_sub: subject };
    let user = await users.findOne(identity);
    if (user && normalizeEmail(user.email) !== email) throw authError('GOOGLE_ACCOUNT_CONFLICT', 'Account address changed.');
    if (!user) {
      const existing = await accountForEmail(users, email);
      const unlinked = { email: existing?.email || email, google_sub: { $exists: false } };
      const link = { $set: identity };
      try {
        user = await users.findOneAndUpdate(unlinked, { ...link, $setOnInsert: { active: true, stocks: [] } },
          { upsert: true, returnDocument: 'after' });
      } catch (error) {
        if (error.code !== 11000) throw error;
        // An email signup can create the same account while Google sign-in is linking it.
        user = await users.findOne(identity) ||
          await users.findOneAndUpdate(unlinked, link, { returnDocument: 'after' }) ||
          await users.findOne(identity);
        if (!user) throw authError('GOOGLE_ACCOUNT_CONFLICT', 'This email is linked to another Google account.');
      }
    }
    return issueSession(auth, user);
  }

  async function issueSession(auth, user) {
    const session = randomBytes(32).toString('hex');
    await auth.insertOne({ _id: 'session:' + hash(session), userId: encodeUserId(user._id), version: SESSION_VERSION,
      expires_at: new Date(now() + SESSION_SECONDS * 1000) });
    return session;
  }

  async function sessionUser(token) {
    if (typeof token !== 'string' || !TOKEN.test(token)) return null;
    const { auth } = await collections();
    const entry = await auth.findOne({ _id: 'session:' + hash(token), version: SESSION_VERSION,
      expires_at: { $gt: new Date(now()) } });
    return entry?.userId || null;
  }

  async function signOut(token) {
    if (typeof token !== 'string' || !TOKEN.test(token)) return;
    const { auth } = await collections();
    await auth.deleteOne({ _id: 'session:' + hash(token) });
  }

  return { signInWithGoogle, sessionUser, signOut };
}

module.exports = { createWatchlistAuth, SESSION_SECONDS };
