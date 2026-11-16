'use strict';
const { getReportsDb } = require('./mongoClient');

async function reports(db) {
  return (db || await getReportsDb()).collection(process.env.MONGODB_COLLECTION || 'daily_reports');
}

async function saveDailyDataToMongo(data, { db } = {}) {
  try {
    if (!data.reportId || data.validation?.reviewerApproved !== true) throw new Error('An approved report and stable ID are required');
    const collection = await reports(db);
    const document = {
      run_date: data.runDate, created_at: new Date(),
      stock_count: data.stocks.length, stocks: data.stocks,
      report: data.reportText, report_html: data.reportHtml, report_subject: data.reportSubject, reviews: data.reviews,
      report_json: data.reportJson, review_history: data.reviewHistory,
      delivery: data.delivery, evidence_version: 3, validation: data.validation, tickers: data.tickers,
    };
    // Replaying an approved analysis never overwrites its original report or delivery outcome.
    await collection.updateOne({ _id: data.reportId }, { $setOnInsert: document }, { upsert: true });
    if (data.delivery.status === 'PENDING') {
      await collection.updateOne({ _id: data.reportId, 'delivery.status': 'DISABLED' },
        { $set: { delivery: { status: 'PENDING' } } });
    }
    const stored = await collection.findOne({ _id: data.reportId }, { projection: { delivery: 1, report_html: 1, report: 1, run_date: 1, report_subject: 1 } });
    if (!stored) throw new Error('Stored report could not be confirmed');
    return { ok: true, insertedId: data.reportId, delivery: stored.delivery,
      message: { subject: stored.report_subject || `Stock Intelligence — ${stored.run_date}`, html: stored.report_html, text: stored.report } };
  } catch {
    return { ok: false, error: 'MongoDB could not confirm the report write' };
  }
}

async function claimDelivery(reportId, { db } = {}) {
  const collection = await reports(db);
  const claimed = await collection.findOneAndUpdate({ _id: reportId, 'delivery.status': 'PENDING' },
    { $set: { delivery: { status: 'SENDING', started_at: new Date(), idempotency_key: reportId } } },
    { returnDocument: 'after', includeResultMetadata: false });
  if (claimed) return { claimed: true, delivery: claimed.delivery };
  const stored = await collection.findOne({ _id: reportId }, { projection: { delivery: 1 } });
  return { claimed: false, delivery: stored?.delivery || { status: 'UNKNOWN' } };
}

async function updateDelivery(reportId, delivery, { db } = {}) {
  if (!['SENT', 'UNKNOWN'].includes(delivery.status)) throw new Error('Invalid delivery transition');
  const result = await (await reports(db)).updateOne({ _id: reportId, 'delivery.status': 'SENDING' },
    { $set: { delivery: { ...delivery, idempotency_key: reportId, updated_at: new Date() } } });
  if (result.matchedCount !== 1) throw new Error('Delivery outcome could not be recorded; reconcile before resending');
}

module.exports = { saveDailyDataToMongo, claimDelivery, updateDelivery };
