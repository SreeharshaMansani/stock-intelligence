'use strict';
require('dotenv').config();
const { randomUUID } = require('node:crypto');
const { buildStockUniverse } = require('./src/watchlist');
const { acquireRunLock } = require('./src/runLock');
const { processStock, unavailableStock } = require('./src/stock');
const { generateReport, llmIdentity, llmQuotaIdentity, validateLLMConfiguration } = require('./src/llm');
const { assembleReport } = require('./src/evidenceReview');
const { prepareStocks } = require('./src/reportInsights');
const { generateReviewedReport } = require('./src/reviewLoop');
const { deliverReport } = require('./src/reportDelivery');
const { loadEmailSettings, createResendTransport } = require('./src/email');
const { renderReportHtml } = require('./src/reportHtml');
const { saveDailyDataToMongo, claimDelivery, updateDelivery } = require('./src/mongo');
const { closeClient } = require('./src/mongoClient');
const { createMemoryStateStore, createMongoStateStore, stableHash } = require('./src/runtimeState');
const { createRequestBudget, positiveInteger } = require('./src/requestBudget');

const STATE_TTL = 2 * 86400000;
const interval = (value, fallback) => value === '0' || value === 0 ? 0 : positiveInteger(value, fallback, 30000);

async function run({ dryRun = false, processCompany = processStock, callLLM = generateReport,
  reviewLLM = callLLM, save = saveDailyDataToMongo, emailEnabled = false, sendEmail,
  claimEmail = claimDelivery, recordDelivery = updateDelivery, stateStore,
  env = process.env, now = Date.now, closeDatabase = true, testRunId = null } = {}) {
  const release = acquireRunLock();
  let state, leaseHeld = false;
  const owner = randomUUID();
  try {
    // Validate configured email before reading the watchlist or spending provider quota.
    if (emailEnabled && !dryRun && sendEmail === undefined) {
      sendEmail = createResendTransport(await loadEmailSettings({ env }));
    }
    if (emailEnabled && !dryRun && typeof sendEmail !== 'function') throw new Error('Email provider adapter is not configured');
    const companies = await buildStockUniverse();
    if (!companies.length) throw new Error('No active companies in the watchlist');
    if (callLLM === generateReport) validateLLMConfiguration(env, 'generation');
    if (reviewLLM === generateReport) validateLLMConfiguration(env, 'review');
    const date = new Date(now()).toLocaleDateString('en-CA', { timeZone: env.TIMEZONE || 'Asia/Kolkata' });
    const context = { date, models: llmIdentity(env), ...(testRunId ? { testRunId } : {}) };
    const reportSubject = `${testRunId ? '[LOCAL TEST] ' : ''}Stock Intelligence — ${date}`;
    const runKey = `run:v3:${stableHash({ companies, context })}`;
    const deadline = now() + 20 * 60000;
    const dataLimit = positiveInteger(env.INDIAN_API_MAX_ATTEMPTS, 4 * companies.length + 2);
    const llmLimit = positiveInteger(env.LLM_MAX_ATTEMPTS, 4, 4);
    const dataInterval = interval(env.INDIAN_API_MIN_INTERVAL_MS, 1000);
    const llmInterval = interval(env.LLM_MIN_INTERVAL_MS, 2000);
    // Production must have durable state available before spending any provider quota.
    state = stateStore || (dryRun ? createMemoryStateStore({ now }) : await createMongoStateStore({ now }));
    leaseHeld = await state.claim('pipeline:lease', owner, 30 * 60000);
    if (!leaseHeld) throw new Error('A pipeline run already owns the database lease');
    const dataBudget = createRequestBudget({ limit: dataLimit, minIntervalMs: dataInterval, deadline, now,
      cooldown: { store: state, identity: { service: 'IndianAPI',
        host: env.INDIAN_API_BASE_URL || 'https://stock.indianapi.in', credential: stableHash(env.INDIAN_API_KEY || '') } } });
    // Both LLM stages are needed for approval, so defer the workflow if either backend is cooling down.
    const llmBudget = createRequestBudget({ limit: llmLimit, minIntervalMs: llmInterval, deadline, now,
      cooldown: { store: state, identity: { service: 'LLM', providers: llmQuotaIdentity(env) } } });
    const previous = await state.get(runKey);
    const resumed = ['AI_PENDING', 'DELIVERY_PENDING'].includes(previous?.status) && Array.isArray(previous.stocks);
    let stocks = resumed ? previous.stocks : null;
    if (!stocks) {
      const collected = [];
      for (const company of companies) {
        try {
          collected.push(await processCompany({ ...company, peers: companies }, { cache: state, budget: dataBudget, env, now: now() }));
        } catch (error) {
          if (error.code === 'STATE_UNAVAILABLE') throw error;
          collected.push(unavailableStock(company));
        }
      }
      stocks = prepareStocks(collected);
    }
    if (!stocks.some(stock => Number.isFinite(stock.trading?.price) || stock.financials?.facts?.length ||
      stock.company_news?.length || stock.upcoming_events?.length)) {
      await state.set(runKey, { status: 'DATA_PENDING', date, reason: 'NO_VERIFIED_EVIDENCE' }, STATE_TTL);
      throw Object.assign(new Error('Market data pending; no verified evidence is available for an AI explanation'),
        { code: 'DATA_PENDING', apiAttempts: { indianApi: dataBudget.used, llm: 0 } });
    }
    await state.set(runKey, { status: 'AI_PENDING', stocks, date }, STATE_TTL);
    let analysis;
    try {
      analysis = await generateReviewedReport(stocks, {
        generate: (prompt, options) => callLLM(prompt, { ...options, env }),
        review: (prompt, options) => reviewLLM(prompt, { ...options, env }),
        store: state, budget: llmBudget, context, now,
      });
    } catch (error) {
      await state.set(runKey, { status: error.code === 'REVIEW_EXHAUSTED' ? 'REJECTED' : 'AI_PENDING',
        stocks, date, analysisId: error.analysisId, reason: error.reason || error.code,
        retryAt: error.retryAt || null }, STATE_TTL);
      error.apiAttempts = { indianApi: dataBudget.used, llm: llmBudget.used };
      throw error;
    }
    const { analysisId, reportJson, reviews, attempts } = analysis;
    const report = assembleReport(stocks, reviews);
    const warnings = reviews.filter(review => review.status !== 'VALIDATED')
      .map(review => `${review.company_id}: ${review.status}`);
    for (const stock of stocks) {
      for (const warning of stock.quality_gate?.warnings || []) warnings.push(`${stock.stock}: ${warning}`);
    }
    const reportHtml = renderReportHtml(stocks, reviews, date);
    const apiAttempts = { indianApi: dataBudget.used, llm: llmBudget.used };
    if (dryRun) {
      return { stored: false, date, warnings, reportJson, reportHtml, attempts, apiAttempts,
        analysisCached: analysis.cached, evidenceResumed: resumed, delivery: { status: 'DRY_RUN' } };
    }
    const stored = await save({ reportId: analysisId, runDate: date, stocks, reportText: report, reportHtml, reportSubject, reviews,
      reportJson, reviewHistory: attempts, delivery: { status: emailEnabled ? 'PENDING' : 'DISABLED' },
      validation: { status: warnings.length ? 'WARN' : 'PASS', reviewerApproved: true, warnings },
      tickers: companies.map(company => company.stock) });
    if (!stored.ok) throw Object.assign(new Error('MongoDB report write failed; email was not attempted'), { code: 'REPORT_STORAGE_FAILED' });
    await state.set(runKey, { status: emailEnabled ? 'DELIVERY_PENDING' : 'COMPLETE', date, analysisId,
      ...(emailEnabled ? { stocks } : {}) }, STATE_TTL);
    let delivery = stored.delivery;
    if (emailEnabled) {
      const claim = await claimEmail(analysisId);
      delivery = claim.delivery;
      if (claim.claimed) {
        try {
          delivery = await deliverReport({ ...(stored.message || { subject: reportSubject, html: reportHtml, text: report }),
            idempotencyKey: analysisId }, { enabled: true, send: sendEmail });
        } catch {
          delivery = { status: 'UNKNOWN', error: 'Provider acceptance was not confirmed; reconcile before resending.' };
        }
        await recordDelivery(analysisId, delivery);
      }
      if (delivery?.status !== 'SENT') {
        throw Object.assign(new Error('Email delivery is unconfirmed; approved report is stored. Reconcile provider status before resending.'),
          { code: 'DELIVERY_UNCONFIRMED' });
      }
      await state.set(runKey, { status: 'COMPLETE', date, analysisId }, STATE_TTL);
    }
    console.log(`Approved report stored for ${date}; LLM attempts: ${llmBudget.used}, IndianAPI attempts: ${dataBudget.used}.`);
    return { stored: true, date, reportId: analysisId, reportHtml, reportJson, warnings, delivery, attempts, apiAttempts,
      analysisCached: analysis.cached, evidenceResumed: resumed };
  } finally {
    try { if (leaseHeld) await state.release('pipeline:lease', owner); }
    finally { try { if (closeDatabase) await closeClient(); } finally { release(); } }
  }
}
module.exports = { run };
if (require.main === module) {
  require('./src/cli').main(process.argv.slice(2)).catch(error => {
    console.error(`Report run failed: ${error.message}`);
    process.exitCode = 1;
  });
}
