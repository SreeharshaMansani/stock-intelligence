'use strict';
/**
 * db.js — SQLite wrapper replacing n8n's dataTable node.
 * Tables:
 *   stock_reports  — one row per (run_date, stock) run
 *   seen_headlines — dedup store for "Remove Duplicates" node logic
 */

const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

let _db = null;

function getDb() {
  if (_db) return _db;

  const dbPath = path.resolve(process.env.DB_PATH || './data/stock_reports.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  _db = new Database(dbPath);
  _db.pragma('journal_mode = WAL');

  try {
    const tableInfo = _db.prepare("PRAGMA table_info(stock_reports)").all();
    const hasT5 = tableInfo.some(col => col.name === 't5_summary');
    if (hasT5) {
      console.log('[DB] Found old t5_summary column. Recreating stock_reports table...');
      _db.exec("DROP TABLE IF EXISTS stock_reports");
    } else {
      // Auto-migrate new fundamental columns if missing
      const colNames = tableInfo.map(c => c.name);
      const newCols = [
        'roe', 'debt_to_equity', 'total_debt', 'pe_ratio', 'profit_margins', 'earnings_growth',
        'interest_coverage', 'revenue_growth', 'eps_growth',
        'operating_cashflow', 'net_income', 'free_cashflow', 'ocf_vs_net_income',
        'forward_pe', 'institutions_pct',
        'promoter_holding_pct', 'promoter_pledge_pct',
        'next_earnings_date', 'fundamentals_fetch_status',
      ];
      for (const col of newCols) {
        if (!colNames.includes(col)) {
          console.log(`[DB] Auto-migrating stock_reports table: adding column ${col}...`);
          _db.exec(`ALTER TABLE stock_reports ADD COLUMN ${col} TEXT DEFAULT 'N/A'`);
        }
      }
    }
  } catch (err) {
    // Ignore error if table does not exist
  }

  _db.exec(`
    CREATE TABLE IF NOT EXISTS stock_reports (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      run_date            TEXT NOT NULL,
      stock               TEXT NOT NULL,
      article_count       INTEGER DEFAULT 0,
      top_headline        TEXT,
      news_text           TEXT,
      avg_sentiment       REAL DEFAULT 0,
      current_price       REAL DEFAULT 0,
      pct_change_1d       REAL DEFAULT 0,
      pct_change_5d       REAL DEFAULT 0,
      distance_52w_high_pct REAL DEFAULT 0,
      sources             TEXT,
      price_status        TEXT,
      roe                    TEXT DEFAULT 'N/A',
      debt_to_equity         TEXT DEFAULT 'N/A',
      total_debt             TEXT DEFAULT 'N/A',
      pe_ratio               TEXT DEFAULT 'N/A',
      profit_margins         TEXT DEFAULT 'N/A',
      earnings_growth        TEXT DEFAULT 'N/A',
      interest_coverage      TEXT DEFAULT 'N/A',
      revenue_growth         TEXT DEFAULT 'N/A',
      eps_growth             TEXT DEFAULT 'N/A',
      operating_cashflow     TEXT DEFAULT 'N/A',
      net_income             TEXT DEFAULT 'N/A',
      free_cashflow          TEXT DEFAULT 'N/A',
      ocf_vs_net_income      TEXT DEFAULT 'N/A',
      forward_pe             TEXT DEFAULT 'N/A',
      institutions_pct       TEXT DEFAULT 'N/A',
      promoter_holding_pct   TEXT DEFAULT 'N/A',
      promoter_pledge_pct    TEXT DEFAULT 'N/A',
      next_earnings_date     TEXT DEFAULT 'N/A',
      fundamentals_fetch_status TEXT DEFAULT 'unknown',
      created_at          TEXT DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_run_date ON stock_reports(run_date);
    CREATE INDEX IF NOT EXISTS idx_stock    ON stock_reports(stock);

    CREATE TABLE IF NOT EXISTS seen_headlines (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      stock      TEXT NOT NULL,
      title_hash TEXT NOT NULL,
      seen_at    TEXT DEFAULT (datetime('now')),
      UNIQUE(stock, title_hash)
    );
  `);

  return _db;
}

/** Delete rows older than N days (Cleanup Old Rows node) */
function cleanupOldRows(days = 3) {
  const db = getDb();
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - days);
  const cutoffStr = cutoff.toISOString().split('T')[0];
  const info = db.prepare(`DELETE FROM stock_reports WHERE run_date < ?`).run(cutoffStr);
  console.log(`[DB] Cleaned up ${info.changes} rows older than ${cutoffStr}`);

  // Also prune old seen_headlines (keep 7 days)
  const cutoff7 = new Date();
  cutoff7.setDate(cutoff7.getDate() - 7);
  db.prepare(`DELETE FROM seen_headlines WHERE seen_at < ?`).run(cutoff7.toISOString());
}

/** Insert a row (Insert Row node) */
function insertRow(row) {
  const db = getDb();
  const na = v => (v != null && v !== '') ? v : 'N/A';
  const params = {
    run_date: row.run_date,
    stock: row.stock,
    article_count: row.article_count || 0,
    top_headline: row.top_headline || '',
    news_text: row.news_text || '',
    avg_sentiment: row.avg_sentiment || 0,
    current_price: row.current_price || 0,
    pct_change_1d: row.pct_change_1d || 0,
    pct_change_5d: row.pct_change_5d || 0,
    distance_52w_high_pct: row.distance_52w_high_pct || 0,
    sources: row.sources || '',
    price_status: row.price_status || 'unknown',
    roe: na(row.roe),
    debt_to_equity: na(row.debt_to_equity),
    total_debt: na(row.total_debt),
    pe_ratio: na(row.pe_ratio),
    profit_margins: na(row.profit_margins),
    earnings_growth: na(row.earnings_growth),
    interest_coverage: na(row.interest_coverage),
    revenue_growth: na(row.revenue_growth),
    eps_growth: na(row.eps_growth),
    operating_cashflow: na(row.operating_cashflow),
    net_income: na(row.net_income),
    free_cashflow: na(row.free_cashflow),
    ocf_vs_net_income: na(row.ocf_vs_net_income),
    forward_pe: na(row.forward_pe),
    institutions_pct: na(row.institutions_pct),
    promoter_holding_pct: na(row.promoter_holding_pct),
    promoter_pledge_pct: na(row.promoter_pledge_pct),
    next_earnings_date: na(row.next_earnings_date),
    fundamentals_fetch_status: na(row.fundamentals_fetch_status),
  };

  db.prepare(`
    INSERT INTO stock_reports
      (run_date, stock, article_count, top_headline, news_text,
       avg_sentiment, current_price, pct_change_1d, pct_change_5d,
       distance_52w_high_pct, sources, price_status,
       roe, debt_to_equity, total_debt, pe_ratio, profit_margins, earnings_growth,
       interest_coverage, revenue_growth, eps_growth,
       operating_cashflow, net_income, free_cashflow, ocf_vs_net_income,
       forward_pe, institutions_pct,
       promoter_holding_pct, promoter_pledge_pct,
       next_earnings_date, fundamentals_fetch_status)
    VALUES
      (@run_date, @stock, @article_count, @top_headline, @news_text,
       @avg_sentiment, @current_price, @pct_change_1d, @pct_change_5d,
       @distance_52w_high_pct, @sources, @price_status,
       @roe, @debt_to_equity, @total_debt, @pe_ratio, @profit_margins, @earnings_growth,
       @interest_coverage, @revenue_growth, @eps_growth,
       @operating_cashflow, @net_income, @free_cashflow, @ocf_vs_net_income,
       @forward_pe, @institutions_pct,
       @promoter_holding_pct, @promoter_pledge_pct,
       @next_earnings_date, @fundamentals_fetch_status)
  `).run(params);
}

/** Get rows from last N days (Get Rows node) */
function getRecentRows(days = 3) {
  const db = getDb();
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - days);
  const cutoffStr = cutoff.toISOString().split('T')[0];
  return db.prepare(`SELECT * FROM stock_reports WHERE run_date >= ? ORDER BY run_date DESC`).all(cutoffStr);
}

/** Dedup check — returns only articles not seen in previous executions */
function filterSeenHeadlines(stock, articles) {
  const db = getDb();
  const insert = db.prepare(`INSERT OR IGNORE INTO seen_headlines (stock, title_hash) VALUES (?, ?)`);

  return articles.filter(article => {
    // simple hash: lowercase title stripped of spaces
    const hash = (article.title || '').toLowerCase().replace(/\s+/g, '').slice(0, 120);
    if (!hash) return false;
    const info = insert.run(stock, hash);
    // changes === 1 means it was new (not seen before)
    return info.changes === 1;
  });
}

/** Get latest successful row for a stock */
function getLatestStockRow(stock) {
  const db = getDb();
  try {
    return db.prepare(`
      SELECT * FROM stock_reports 
      WHERE stock = ? AND price_status = 'ok' 
      ORDER BY run_date DESC 
      LIMIT 1
    `).get(stock);
  } catch (err) {
    console.warn(`[DB] Failed to get latest stock row for ${stock}:`, err.message);
    return null;
  }
}

module.exports = { cleanupOldRows, insertRow, getRecentRows, filterSeenHeadlines, getLatestStockRow };
