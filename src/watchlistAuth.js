'use strict';
const { createHash, randomBytes, randomInt, timingSafeEqual } = require('node:crypto');
const { getConfigDb } = require('./mongoClient');
const { normalizeEmail, encodeUserId } = require('./watchlist');

const MINUTE = 60000;
const CODE_LIFETIME = 10 * MINUTE;
const SESSION_SECONDS = 24 * 60 * 60;
const SESSION_VERSION = 2; // Older sessions lost the MongoDB ID type and must sign in again.
const TOKEN = /^[a-f0-9]{64}$/;
const hash = value => createHash('sha256').update(value).digest('hex');
const authError = (code, message) => Object.assign(new Error(message), { code });
const expiredCode = () => authError('INVALID_CODE', 'That code is invalid or expired. Request a new code if needed.');

function createWatchlistAuth({ sendCode, now = Date.now } = {}) {
  let setup;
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

  async function requestCode(value) {
    const email = normalizeEmail(value);
    if (!email) throw authError('INVALID_EMAIL', 'Enter a valid email address.');

    const { auth } = await collections();
    const time = now();
    const emailKey = 'rate:email:' + hash(email);
    const cooldown = { expires_at: new Date(time + MINUTE) };
    // Upsert by ID alone. An active record must match the upsert instead of causing a duplicate insert.
    for (let attempt = 0; ; attempt++) {
      const previous = await auth.findOneAndUpdate({ _id: emailKey }, { $setOnInsert: cooldown },
        { upsert: true, returnDocument: 'before' });
      if (!previous) break;
      if (previous.expires_at instanceof Date && previous.expires_at.getTime() > time) {
        throw authError('CODE_RATE_LIMIT', 'Wait a minute before requesting another code.');
      }
      const expires_at = Object.hasOwn(previous, 'expires_at')
        ? { $eq: previous.expires_at } : { $exists: false };
      const updated = await auth.updateOne({ _id: emailKey, expires_at }, { $set: cooldown });
      if (updated.matchedCount) break;
      if (attempt === 2) throw authError('CODE_UNAVAILABLE', 'The code could not be requested. Try again.');
    }

    const hour = 60 * MINUTE;
    const bucket = Math.floor(time / hour);
    const limit = await auth.findOneAndUpdate({ _id: 'rate:hour:' + bucket },
      { $inc: { count: 1 }, $setOnInsert: { expires_at: new Date((bucket + 1) * hour) } },
      { upsert: true, returnDocument: 'after' });
    if (limit.count > 30) throw authError('CODE_RATE_LIMIT', 'The email service is busy. Try again later.');

    const challenge = randomBytes(32).toString('hex');
    const code = String(randomInt(1000000)).padStart(6, '0');
    const challengeId = 'code:' + hash(challenge);
    await auth.insertOne({ _id: challengeId, email, code_hash: hash(challenge + code),
      remaining: 5, expires_at: new Date(time + CODE_LIFETIME) });
    try {
      await sendCode(email, code, challengeId.slice(5));
    } catch (error) {
      console.warn('[Watchlist] Code delivery failed', {
        reason: error?.code === 'EMAIL_CONFIG_ERROR' ? 'sender configuration' : 'provider acceptance unconfirmed',
        providerStatus: Number.isInteger(error?.providerStatus) ? error.providerStatus : undefined,
      });
      await auth.deleteOne({ _id: challengeId });
      throw authError('CODE_UNAVAILABLE', 'The code could not be sent. Try again in a minute.');
    }
    return challenge;
  }

  async function verifyCode(challenge, code) {
    if (typeof challenge !== 'string' || !TOKEN.test(challenge) || typeof code !== 'string' || !/^\d{6}$/.test(code)) {
      throw expiredCode();
    }
    const { auth, users } = await collections();
    const key = { _id: 'code:' + hash(challenge), expires_at: { $gt: new Date(now()) } };
    const attempt = await auth.findOneAndUpdate({ ...key, remaining: { $gt: 0 } }, { $inc: { remaining: -1 } },
      { returnDocument: 'before' });
    if (!attempt || !timingSafeEqual(Buffer.from(attempt.code_hash, 'hex'), Buffer.from(hash(challenge + code), 'hex'))) {
      throw expiredCode();
    }
    const consumed = await auth.deleteOne({ ...key, expires_at: { $gt: new Date(now()) } });
    if (!consumed.deletedCount) throw expiredCode();

    const email = attempt.email;
    let user;
    try {
      user = await users.findOneAndUpdate({ email }, { $setOnInsert: { active: true, stocks: [] } },
        { upsert: true, returnDocument: 'after' });
    } catch (error) {
      if (error.code !== 11000) throw error;
      user = await users.findOne({ email });
      if (!user) throw error;
    }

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

  return { requestCode, verifyCode, sessionUser, signOut };
}

module.exports = { createWatchlistAuth, SESSION_SECONDS };
