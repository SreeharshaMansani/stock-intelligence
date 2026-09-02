'use strict';
// API control server and admin dashboard

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

require('dotenv').config();

const PORT = parseInt(process.env.PORT || '3000', 10);
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';

// Track the last date the pipeline was triggered
let lastRunDate = null;

// ──────────────────────────────────────────────
// MongoDB helpers (lazy init)
// ──────────────────────────────────────────────
let _db = null;
async function getDb() {
  if (_db) return _db;
  const { MongoClient } = require('mongodb');
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI not set');
  const client = new MongoClient(uri, { tls: true, connectTimeoutMS: 10000, serverSelectionTimeoutMS: 10000 });
  await client.connect();
  _db = client.db(process.env.MONGODB_DB_NAME || 'stock_intelligence');
  return _db;
}

// ──────────────────────────────────────────────
// Auth middleware
// ──────────────────────────────────────────────
function isAuthorized(req) {
  if (!ADMIN_TOKEN) return true; // no token configured = open access
  const auth = req.headers['authorization'] || '';
  return auth === `Bearer ${ADMIN_TOKEN}`;
}

// ──────────────────────────────────────────────
// Request body parser
// ──────────────────────────────────────────────
function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); }
      catch (e) { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

// ──────────────────────────────────────────────
// JSON response helpers
// ──────────────────────────────────────────────
function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(data));
}

function error(res, msg, status = 400) {
  json(res, { error: msg }, status);
}

// ──────────────────────────────────────────────
// URL parser
// ──────────────────────────────────────────────
function parseUrl(url) {
  const [pathname, query] = (url || '').split('?');
  const params = {};
  if (query) {
    query.split('&').forEach(p => {
      const [k, v] = p.split('=');
      params[k] = decodeURIComponent(v || '');
    });
  }
  return { pathname: pathname.replace(/\/+$/, '') || '/', params };
}

// ──────────────────────────────────────────────
// Server
// ──────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    });
    res.end();
    return;
  }

  const { pathname, params } = parseUrl(req.url);
  console.log(`[HTTP] ${req.method} ${pathname}`);

  // ── Public endpoints (no auth) ──────────────────────────────

  // Serve admin dashboard UI
  if (pathname === '/' && req.method === 'GET') {
    const htmlPath = path.join(__dirname, 'public', 'index.html');
    try {
      const html = fs.readFileSync(htmlPath, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(html);
    } catch {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('Stock Intelligence Dashboard — public/index.html not found');
    }
    return;
  }

  // Health check
  if (pathname === '/wake' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('awake');
    return;
  }

  // Pipeline trigger (Cloudflare Worker calls this — no auth)
  if (pathname === '/api/cron-trigger' && req.method === 'GET') {
    const isForce = params.force === 'true';
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

    if (lastRunDate === today && !isForce) {
      console.log(`[Cron-Trigger] Already ran today (${today}). Skipping.`);
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('already-ran-today');
      return;
    }

    lastRunDate = today;
    console.log(`[Cron-Trigger] Triggering pipeline for ${today}${isForce ? ' (FORCE)' : ''}...`);

    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('okay');

    const isWindows = process.platform === 'win32';
    const command = isWindows ? 'node.exe' : 'node';
    const child = spawn(command, ['index.js', '--now'], { stdio: 'inherit', cwd: process.cwd() });
    child.on('error', (err) => console.error('[Cron-Trigger] Failed:', err.message));
    return;
  }

  // ── Protected endpoints (auth required) ─────────────────────

  if (pathname.startsWith('/api/') && pathname !== '/api/cron-trigger') {
    if (!isAuthorized(req)) {
      return error(res, 'Unauthorized. Set Authorization: Bearer <ADMIN_TOKEN>', 401);
    }
  }

  try {
    // ── STOCKS CRUD ───────────────────────────────────────────
    if (pathname === '/api/stocks' && req.method === 'GET') {
      const db = await getDb();
      const stocks = await db.collection('stocks_config').find({}).sort({ ticker: 1 }).toArray();
      return json(res, { stocks });
    }

    if (pathname === '/api/stocks' && req.method === 'POST') {
      const body = await parseBody(req);
      if (!body.ticker) return error(res, 'ticker is required');
      const db = await getDb();
      const doc = {
        ticker: body.ticker.trim(),
        simple: body.simple || '',
        query: body.query || '',
        aliases: body.aliases || [],
        sector_summary: body.sector_summary || '',
        active: body.active !== false,
      };
      await db.collection('stocks_config').updateOne(
        { ticker: doc.ticker },
        { $set: doc },
        { upsert: true }
      );
      return json(res, { ok: true, stock: doc }, 201);
    }

    // PUT /api/stocks/TATASTEEL.NS
    const stockMatch = pathname.match(/^\/api\/stocks\/(.+)$/);
    if (stockMatch && req.method === 'PUT') {
      const ticker = decodeURIComponent(stockMatch[1]);
      const body = await parseBody(req);
      const db = await getDb();
      const update = {};
      if (body.simple !== undefined) update.simple = body.simple;
      if (body.query !== undefined) update.query = body.query;
      if (body.aliases !== undefined) update.aliases = body.aliases;
      if (body.sector_summary !== undefined) update.sector_summary = body.sector_summary;
      if (body.active !== undefined) update.active = body.active;
      const result = await db.collection('stocks_config').updateOne({ ticker }, { $set: update });
      if (result.matchedCount === 0) return error(res, 'Stock not found', 404);
      return json(res, { ok: true, modified: result.modifiedCount });
    }

    if (stockMatch && req.method === 'DELETE') {
      const ticker = decodeURIComponent(stockMatch[1]);
      const db = await getDb();
      await db.collection('stocks_config').updateOne({ ticker }, { $set: { active: false } });
      return json(res, { ok: true, deactivated: ticker });
    }

    // ── EXPOSURES CRUD ────────────────────────────────────────
    if (pathname === '/api/exposures' && req.method === 'GET') {
      const db = await getDb();
      const ticker = params.ticker || null;
      const filter = ticker ? { ticker } : {};
      const exposures = await db.collection('exposures').find(filter).sort({ ticker: 1 }).toArray();
      return json(res, { exposures });
    }

    if (pathname === '/api/exposures' && req.method === 'POST') {
      const body = await parseBody(req);
      if (!body.ticker || !body.exposure_term) return error(res, 'ticker and exposure_term are required');
      const db = await getDb();
      const doc = { ticker: body.ticker.trim(), exposure_term: body.exposure_term.trim() };
      await db.collection('exposures').insertOne(doc);
      return json(res, { ok: true, exposure: doc }, 201);
    }

    const expMatch = pathname.match(/^\/api\/exposures\/(.+)$/);
    if (expMatch && req.method === 'DELETE') {
      const { ObjectId } = require('mongodb');
      const id = expMatch[1];
      const db = await getDb();
      try {
        await db.collection('exposures').deleteOne({ _id: new ObjectId(id) });
      } catch {
        return error(res, 'Invalid exposure ID', 400);
      }
      return json(res, { ok: true, deleted: id });
    }

    // ── RUNS ──────────────────────────────────────────────────
    if (pathname === '/api/runs' && req.method === 'GET') {
      const db = await getDb();
      const limit = parseInt(params.limit || '10', 10);
      const runs = await db.collection('daily_reports')
        .find({})
        .sort({ created_at: -1 })
        .limit(limit)
        .project({ run_date: 1, created_at: 1, stock_count: 1, tickers: 1 })
        .toArray();
      return json(res, { runs });
    }

    const runMatch = pathname.match(/^\/api\/runs\/(.+)$/);
    if (runMatch && req.method === 'GET') {
      const date = runMatch[1];
      const db = await getDb();
      const run = await db.collection('daily_reports').findOne({ run_date: date });
      if (!run) return error(res, 'Run not found', 404);
      return json(res, { run });
    }

    // ── CONFIG ────────────────────────────────────────────────
    if (pathname === '/api/config' && req.method === 'GET') {
      const db = await getDb();
      const docs = await db.collection('app_config').find({}).toArray();
      // Redact sensitive values
      const config = docs.map(doc => {
        const isSecret = /key|secret|token|password|uri/i.test(doc.key);
        return {
          key: doc.key,
          value: isSecret ? '••••••' + (doc.value || '').slice(-4) : doc.value,
          _id: doc._id,
        };
      });
      return json(res, { config });
    }

    if (pathname === '/api/config' && req.method === 'PUT') {
      const body = await parseBody(req);
      if (!body.key) return error(res, 'key is required');
      const db = await getDb();
      await db.collection('app_config').updateOne(
        { key: body.key },
        { $set: { key: body.key, value: body.value } },
        { upsert: true }
      );
      return json(res, { ok: true, key: body.key });
    }

  } catch (err) {
    console.error('[API Error]', err.message);
    return error(res, err.message, 500);
  }

  // Fallback
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not Found');
});

server.listen(PORT, () => {
  console.log('═'.repeat(60));
  console.log(`Stock Intelligence API Server at http://localhost:${PORT}`);
  console.log(`  Admin Dashboard : http://localhost:${PORT}/`);
  console.log(`  Health Check    : http://localhost:${PORT}/wake`);
  console.log(`  Cron Trigger    : http://localhost:${PORT}/api/cron-trigger`);
  console.log('═'.repeat(60));
});
