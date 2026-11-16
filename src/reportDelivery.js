'use strict';

// Provider adapters must resolve with { status: 'SENT', messageId: '...' } only after acceptance.
async function deliverReport(message, { enabled = false, send } = {}) {
  if (!enabled) return { status: 'DISABLED' };
  if (typeof send !== 'function') throw new Error('Email delivery requires a configured provider adapter');
  const result = await send(message);
  if (result?.status !== 'SENT' || typeof result.messageId !== 'string' || !result.messageId) {
    throw new Error('Email provider did not confirm acceptance');
  }
  return { status: 'SENT', messageId: result.messageId };
}
module.exports = { deliverReport };
