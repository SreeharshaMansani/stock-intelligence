'use strict';
const { getReportsDb } = require('./mongoClient');

async function reports(db) {
  return (db || await getReportsDb()).collection(process.env.MONGODB_COLLECTION || 'daily_reports');
}

async function loadDailyReport(reportId, userId, { db } = {}) {
  try {
    return await (await reports(db)).findOne({ _id: reportId, user_id: userId });
  } catch {
    throw Object.assign(new Error('MongoDB could not confirm whether the report already exists'),
      { code: 'REPORT_STORAGE_FAILED' });
  }
}

async function loadPreviousReport(userId, date, { db } = {}) {
  return (await reports(db)).findOne({
    user_id: userId, run_date: { $lt: date }, report_subject: { $not: /\[LOCAL TEST\]/ },
  }, { sort: { run_date: -1, _id: -1 }, projection: { tickers: 1, comparison_snapshot: 1 } });
}

async function saveDailyDataToMongo(data, { db } = {}) {
  try {
    const completedPartial = data.validation?.completed === true && data.validation.status === 'PARTIAL' &&
      data.validation.reviewerApproved === false && data.reportJson?.status === 'PARTIAL' &&
      data.reviews?.some(review => review.accepted === false);
    if (!data.reportId || !data.userId || (data.validation?.reviewerApproved !== true && !completedPartial)) {
      throw new Error('A completed report with a user and stable ID is required');
    }
    const collection = await reports(db);
    const document = {
      user_id: data.userId, run_date: data.runDate, created_at: new Date(), analysis_id: data.analysisId,
      stock_count: data.tickers.length,
      report: data.reportText, report_html: data.reportHtml, report_subject: data.reportSubject, reviews: data.reviews,
      report_json: data.reportJson, review_history: data.reviewHistory, llm_calls: data.llmCalls,
      delivery: data.delivery, evidence_version: 4, validation: data.validation, tickers: data.tickers,
      report_status: data.status, api_attempts: data.apiAttempts,
      ...(data.comparisonSnapshot ? { comparison_snapshot: data.comparisonSnapshot } : {}),
      ...(data.changes ? { report_changes: data.changes } : {}),
    };
    // Replaying a completed analysis never overwrites its original report or delivery outcome.
    const key = { _id: data.reportId, user_id: data.userId };
    await collection.updateOne(key, { $setOnInsert: document }, { upsert: true });
    const stored = await collection.findOne(key);
    if (!stored) throw new Error('Stored report could not be confirmed');
    return { ok: true, report: stored };
  } catch {
    return { ok: false, error: 'MongoDB could not confirm the report write' };
  }
}

async function claimDelivery(reportId, { userId, db } = {}) {
  const collection = await reports(db);
  const key = { _id: reportId, user_id: userId };
  await collection.updateOne({ ...key, 'delivery.status': 'DISABLED' }, { $set: { delivery: { status: 'PENDING' } } });
  const claimed = await collection.findOneAndUpdate({ ...key, 'delivery.status': 'PENDING' },
    { $set: { delivery: { status: 'SENDING', started_at: new Date(), idempotency_key: reportId } } },
    { returnDocument: 'after', includeResultMetadata: false });
  if (claimed) return { claimed: true, delivery: claimed.delivery };
  const stored = await collection.findOne(key, { projection: { delivery: 1 } });
  return { claimed: false, delivery: stored?.delivery || { status: 'UNKNOWN' } };
}

async function updateDelivery(reportId, delivery, { userId, db } = {}) {
  if (!['SENT', 'UNKNOWN'].includes(delivery.status)) throw new Error('Invalid delivery transition');
  const result = await (await reports(db)).updateOne({ _id: reportId, user_id: userId, 'delivery.status': 'SENDING' },
    { $set: { delivery: { ...delivery, idempotency_key: reportId, updated_at: new Date() } } });
  if (result.matchedCount !== 1) throw new Error('Delivery outcome could not be recorded; reconcile before resending');
}

module.exports = { loadDailyReport, loadPreviousReport, saveDailyDataToMongo, claimDelivery, updateDelivery };
