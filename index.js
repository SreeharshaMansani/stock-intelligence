'use strict';
require('dotenv').config();
const { randomUUID } = require('node:crypto');
const { loadActiveRecipient } = require('./src/watchlist');
const { processStock, unavailableStock } = require('./src/stock');
const { generateReport, prepareLLM } = require('./src/llm');
const { assembleReport } = require('./src/evidenceReview');
const { prepareStocks } = require('./src/reportInsights');
const { generateReviewedReport, LLM_ATTEMPT_LIMIT } = require('./src/reviewLoop');
const { deliverStoredReport } = require('./src/reportDelivery');
const { createResendTransport } = require('./src/email');
const { renderReportHtml } = require('./src/reportHtml');
const { comparisonSnapshot, compareReports } = require('./src/reportChanges');
const { loadDailyReport, loadPreviousReport, saveDailyDataToMongo, claimDelivery, updateDelivery } = require('./src/mongo');
const { createMemoryStateStore, createMongoStateStore, stableHash } = require('./src/runtimeState');
const { createRequestBudget, positiveInteger } = require('./src/requestBudget');

const STATE_TTL = 2 * 86400000;
const RUN_WINDOW = 20 * 60000;
const interval = (value, fallback) => value === '0' || value === 0 ? 0 : positiveInteger(value, fallback, 30000);
const deferred = () => Object.assign(new Error('Run paused; resume on the next execution'), { code: 'RUN_DEFERRED' });

async function run(user, { dryRun = false, processCompany = processStock, callLLM = generateReport,
  reviewLLM = callLLM, save = saveDailyDataToMongo, emailEnabled = false, sendEmail,
  loadReport = loadDailyReport, loadPrevious = loadPreviousReport, claimEmail = claimDelivery, recordDelivery = updateDelivery, stateStore,
  lookupRecipient = loadActiveRecipient, env = process.env, now = Date.now, reportDate, signal,
  deadline = now() + RUN_WINDOW, testRunId = null } = {}) {
  const { userId, companies } = user || {};
  if (typeof userId !== 'string' || !userId || user.active !== true || !Array.isArray(companies) || !companies.length) {
    throw Object.assign(new Error('An active user with a nonempty watchlist is required'), { code: 'WATCHLIST_UNAVAILABLE' });
  }
  const userKey = stableHash(userId);
  const date = reportDate || new Date(now()).toLocaleDateString('en-CA', { timeZone: env.TIMEZONE || 'Asia/Kolkata' });
  const reportId = stableHash({ userId, date, testRunId });
  const shouldEmail = emailEnabled && !dryRun;
  deadline = Math.min(deadline, now() + RUN_WINDOW);
  const remaining = deadline - now();
  if (signal?.aborted || remaining <= 0) throw deferred();
  const timeout = AbortSignal.timeout(Math.max(1, Math.ceil(remaining)));
  const runSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const checkDeadline = () => { if (runSignal.aborted || now() >= deadline) throw deferred(); };
  const getSender = () => {
    if (sendEmail === undefined) sendEmail = createResendTransport(env);
    if (typeof sendEmail !== 'function') {
      throw Object.assign(new Error('Email provider adapter is not configured'), { code: 'EMAIL_CONFIG_ERROR' });
    }
    return sendEmail;
  };
  let state, leaseHeld = false;
  const owner = `${userKey}:${randomUUID()}`;
  try {
    // Keep the global lease so different users cannot overlap across local and scheduled processes.
    state = stateStore || (dryRun ? createMemoryStateStore({ now }) : await createMongoStateStore({ now }));
    leaseHeld = await state.claim('pipeline:lease', owner, 30 * 60000);
    if (!leaseHeld) throw Object.assign(new Error('A pipeline run already owns the database lease'), { code: 'RUN_BUSY' });
    const finish = async (stored, details = {}) => {
      const delivery = shouldEmail ? await deliverStoredReport(stored, {
        reportId, userId, lookupRecipient, claimEmail, recordDelivery, getSender,
        checkDeadline,
      }) : stored.delivery;
      const skipped = delivery?.status === 'SKIPPED' ? 'INACTIVE_OR_EMPTY' : null;
      return { stored: true, date, reportId, status: stored.report_status, llmCalls: stored.llm_calls,
        reportHtml: stored.report_html, reportJson: stored.report_json, warnings: stored.validation.warnings, changes: stored.report_changes,
        delivery, attempts: stored.review_history, apiAttempts: stored.api_attempts, ...(skipped ? { skipped } : {}), ...details };
    };
    if (!dryRun) {
      const stored = await loadReport(reportId, userId);
      if (stored) return await finish(stored, { reportResumed: true });
    }

    checkDeadline();
    if (shouldEmail) getSender();
    const { models, quotaIdentity, quotaIdentities, generate, review, checkInput } = prepareLLM({
      env, signal: runSignal, generate: callLLM, review: reviewLLM,
    });
    const context = { userId, date, models, ...(testRunId ? { testRunId } : {}) };
    let reportSubject = `${testRunId ? '[LOCAL TEST] ' : ''}Stock Intelligence — ${date}`;
    const runKey = `run:v5:${stableHash({ companies, context })}`;
    const dataLimit = positiveInteger(env.INDIAN_API_MAX_ATTEMPTS, 4 * companies.length + 2);
    const dataInterval = interval(env.INDIAN_API_MIN_INTERVAL_MS, 1000);
    const llmInterval = interval(env.LLM_MIN_INTERVAL_MS, 2000);
    const dataBudget = createRequestBudget({ limit: dataLimit, minIntervalMs: dataInterval, deadline, signal: runSignal, now,
      cooldown: { store: state, identity: { service: 'IndianAPI',
        host: env.INDIAN_API_BASE_URL || 'https://stock.indianapi.in', credential: stableHash(env.INDIAN_API_KEY || '') } } });
    // Both LLM stages are needed for approval, so defer the workflow if either backend is cooling down.
    const llmBudget = createRequestBudget({ limit: LLM_ATTEMPT_LIMIT, minIntervalMs: llmInterval,
      maxWaitMs: positiveInteger(env.LLM_MAX_WAIT_MS, 60000, 120000), deadline, signal: runSignal, now,
      cooldown: { store: state, identity: { service: 'LLM', providers: quotaIdentity },
        identities: Object.fromEntries(Object.entries(quotaIdentities).map(([role, provider]) => [role, { service: 'LLM', provider }])) } });
    const previous = await state.get(runKey);
    const resumed = ['DATA_COLLECTING', 'AI_PENDING'].includes(previous?.status) && Array.isArray(previous.stocks);
    let stocks = resumed && previous.status === 'AI_PENDING' ? previous.stocks : null;
    if (!stocks) {
      const collected = resumed ? previous.stocks : [];
      for (const company of companies.slice(collected.length)) {
        checkDeadline();
        try {
          const stock = await processCompany({ ...company, peers: companies },
            { budget: dataBudget, env, now: now(), signal: runSignal });
          // A canceled collector may return partial/unavailable data; retry that company.
          checkDeadline();
          collected.push(stock);
        } catch (error) {
          if (error.code === 'STATE_UNAVAILABLE') throw error;
          checkDeadline();
          if (['RUN_DEFERRED', 'REQUEST_DEFERRED'].includes(error.code)) throw deferred();
          collected.push(unavailableStock(company));
        }
        await state.set(runKey, { status: 'DATA_COLLECTING', stocks: collected, date }, STATE_TTL);
      }
      stocks = prepareStocks(collected);
    }
    checkDeadline();
    if (!stocks.some(stock => Number.isFinite(stock.trading?.price) || stock.financials?.facts?.length ||
      stock.company_news?.length || stock.upcoming_events?.length)) {
      const retryAt = dataBudget.retryAt;
      await state.set(runKey, { status: 'DATA_PENDING', date, reason: 'NO_VERIFIED_EVIDENCE', retryAt }, STATE_TTL);
      throw Object.assign(new Error('Market data pending; no verified evidence is available for an AI explanation'),
        { code: 'DATA_PENDING', retryAt, apiAttempts: { indianApi: dataBudget.used, llm: 0 } });
    }
    await state.set(runKey, { status: 'AI_PENDING', stocks, date }, STATE_TTL);
    let analysis;
    try {
      analysis = await generateReviewedReport(stocks, {
        generate, review, checkInput, store: state, budget: llmBudget, context, now, trackReviewerHandoffs: !dryRun,
      });
    } catch (error) {
      await state.set(runKey, { status: 'AI_PENDING',
        stocks, date, analysisId: error.analysisId, reason: error.reason || error.code,
        retryAt: error.retryAt || null }, STATE_TTL);
      error.apiAttempts = { indianApi: dataBudget.used, llm: llmBudget.used };
      throw error;
    }
    const { analysisId, reportJson, reviews, attempts } = analysis;
    const partial = analysis.status === 'PARTIAL';
    if (partial) reportSubject = `[PARTIAL] ${reportSubject}`;
    const snapshot = comparisonSnapshot(stocks);
    const previousReport = await Promise.resolve().then(() => loadPrevious(userId, date)).catch(() => undefined);
    const changes = previousReport === undefined
      ? ['Previous report comparison is temporarily unavailable.'] : compareReports(snapshot, previousReport);
    const report = assembleReport(stocks, reviews, changes);
    const warnings = reviews.filter(review => review.status !== 'VALIDATED')
      .map(review => `${review.company_id}: ${review.status}`);
    for (const stock of stocks) {
      for (const warning of stock.quality_gate?.warnings || []) warnings.push(`${stock.stock}: ${warning}`);
    }
    const reportHtml = renderReportHtml(stocks, reviews, date, changes);
    const apiAttempts = { indianApi: dataBudget.used, llm: llmBudget.used };
    if (dryRun) {
      return { stored: false, date, status: analysis.status, llmCalls: analysis.calls, warnings, reportJson, reportHtml, attempts, apiAttempts, changes,
        analysisCached: analysis.cached, evidenceResumed: resumed, delivery: { status: 'DRY_RUN' } };
    }
    const stored = await save({ reportId, userId, analysisId, runDate: date, reportText: report, reportHtml, reportSubject, reviews,
      reportJson, reviewHistory: attempts, llmCalls: analysis.calls, status: analysis.status, apiAttempts,
      delivery: { status: shouldEmail ? 'PENDING' : 'DISABLED' },
      validation: { status: partial ? 'PARTIAL' : warnings.length ? 'WARN' : 'PASS',
        completed: true, reviewerApproved: !partial, warnings },
      tickers: companies.map(company => company.stock), comparisonSnapshot: snapshot, changes });
    if (!stored.ok) throw Object.assign(new Error('MongoDB report write failed; email was not attempted'), { code: 'REPORT_STORAGE_FAILED' });
    const result = await finish(stored.report, { analysisCached: analysis.cached, evidenceResumed: resumed });
    console.log(`${analysis.status} report stored for ${date}; LLM attempts: ${llmBudget.used}, IndianAPI attempts: ${dataBudget.used}.`);
    return result;
  } finally {
    if (leaseHeld) await state.release('pipeline:lease', owner);
  }
}
module.exports = { run };
if (require.main === module) {
  require('./src/cli').main(process.argv.slice(2)).catch(error => {
    if (error.code === 'AI_PENDING') {
      const details = [error.role === 'review' ? 'reviewer' : 'writer', error.reason];
      if (Number.isInteger(error.status)) details.push(`HTTP ${error.status}`);
      if (error.retryAt) details.push(`retry after ${new Date(error.retryAt).toISOString()}`);
      const next = process.argv[2] === '--dry-run' ? 'A new dry run starts over.' : 'Rerun to resume saved review state.';
      console.error(`Report run failed: AI work paused (${details.join(', ')}). ${next}`);
    } else {
      console.error(`Report run failed: ${error.message}`);
    }
    process.exitCode = 1;
  });
}
