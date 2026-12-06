'use strict';

async function deliverStoredReport(stored, { reportId, userId, lookupRecipient, claimEmail, recordDelivery, getSender, checkDeadline }) {
  const unconfirmed = message => Object.assign(new Error(message), { code: 'DELIVERY_UNCONFIRMED', reportId });
  const storageFailed = message => Object.assign(new Error(message), { code: 'REPORT_STORAGE_FAILED', reportId });
  const reconcile = 'Email delivery is unconfirmed; reconcile before another send.';
  if (stored.delivery?.status === 'SENT') return stored.delivery;
  if (['SENDING', 'UNKNOWN'].includes(stored.delivery?.status)) throw unconfirmed(reconcile);

  checkDeadline();
  const to = await lookupRecipient(userId);
  if (!to) return { status: 'SKIPPED' };
  const send = getSender();
  checkDeadline();
  let claim;
  try { claim = await claimEmail(reportId, { userId }); }
  catch { throw storageFailed('The delivery claim could not be confirmed. Resume from the saved report.'); }
  let delivery = claim.delivery;
  if (claim.claimed) {
    try {
      const messageId = await send({ to, subject: stored.report_subject, html: stored.report_html,
        text: stored.report, idempotencyKey: reportId });
      delivery = { status: 'SENT', messageId };
    } catch {
      delivery = { status: 'UNKNOWN', error: 'Provider acceptance was not confirmed; reconcile before another send.' };
    }
    try { await recordDelivery(reportId, delivery, { userId }); }
    catch { throw storageFailed('The email outcome could not be confirmed in MongoDB. Resume to recheck the saved delivery state.'); }
  }
  if (delivery?.status !== 'SENT') throw unconfirmed(reconcile);
  return delivery;
}

module.exports = { deliverStoredReport };
