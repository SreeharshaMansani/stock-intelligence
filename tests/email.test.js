'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadEmailSettings, createResendTransport } = require('../src/email');
const settings = { RESEND_API_KEY: 'fake-key', RESEND_FROM_EMAIL: 'Reports <reports@example.com>', REPORT_TO: 'reader@example.com' };
const message = { subject: 'Stock report', html: '<p>Approved report</p>', text: 'Approved report', idempotencyKey: 'report_123' };

test('complete email environment avoids legacy database access', async () => {
  assert.deepEqual(await loadEmailSettings({ env: settings, getDb: () => assert.fail('unexpected database read') }), settings);
});

test('legacy app_config fills only missing mail settings and environment wins', async () => {
  const loaded = await loadEmailSettings({ env: { MONGODB_URI: 'fake', RESEND_API_KEY: settings.RESEND_API_KEY },
    getDb: async () => ({ collection(name) {
      assert.equal(name, 'app_config');
      return { find(query) {
        assert.deepEqual(query, { key: { $in: ['RESEND_API_KEY', 'RESEND_FROM_EMAIL', 'REPORT_TO'] } });
        return { toArray: async () => [
          { key: 'RESEND_API_KEY', value: 'old-key' }, { key: 'RESEND_FROM_EMAIL', value: settings.RESEND_FROM_EMAIL },
          { key: 'REPORT_TO', value: settings.REPORT_TO }, { key: 'UNRELATED_SECRET', value: 'not-returned' },
        ] };
      } };
    } }) });
  assert.deepEqual(loaded, settings);
  await assert.rejects(loadEmailSettings({ env: { MONGODB_URI: 'fake' }, getDb: () => { throw new Error('private-database-uri'); } }),
    error => error.code === 'EMAIL_CONFIG_ERROR' && !error.message.includes('private-database-uri'));
});

test('Resend receives the persisted message, unique recipients and idempotency header', async () => {
  let calls = 0;
  const send = createResendTransport({ ...settings, RESEND_API_KEY: '"fake-key"', REPORT_TO: 'reader@example.com, second@example.com,reader@example.com' },
    { http: { async post(url, body, options) {
      calls++;
      assert.equal(url, 'https://api.resend.com/emails');
      assert.deepEqual(body, { from: settings.RESEND_FROM_EMAIL, to: ['reader@example.com', 'second@example.com'],
        subject: message.subject, html: message.html, text: message.text });
      assert.equal(options.headers.Authorization, 'Bearer fake-key');
      assert.equal(options.headers['Idempotency-Key'], message.idempotencyKey);
      assert.equal(options.maxRedirects, 0);
      assert.equal(options.timeout, 40000);
      return { status: 200, data: { id: 'email-123' } };
    } } });
  assert.deepEqual(await send(message), { status: 'SENT', messageId: 'email-123' });
  assert.equal(calls, 1);
});

test('email settings and message validation stop invalid sends', async () => {
  for (const invalid of [{}, { ...settings, RESEND_API_KEY: "''" }, { ...settings, RESEND_API_KEY: 'key\ninjected' },
    { ...settings, REPORT_TO: 'not-an-email' }, { ...settings, RESEND_FROM_EMAIL: 'Name\r\n<reports@example.com>' }]) {
    assert.throws(() => createResendTransport(invalid), error => error.code === 'EMAIL_CONFIG_ERROR');
  }
  const send = createResendTransport(settings, { http: { post: () => assert.fail('invalid message must not send') } });
  for (const invalid of [{ ...message, idempotencyKey: '' }, { ...message, html: '' }, { ...message, subject: 'Title\nInjected' }]) {
    await assert.rejects(send(invalid), error => error.code === 'EMAIL_CONFIG_ERROR');
  }
});

test('unconfirmed Resend outcomes do not retry or expose provider secrets', async () => {
  for (const response of [null, { status: 429, data: { id: 'invalid' } }, { status: 200, data: {} },
    { status: 200, data: { id: 'id', error: 'private-provider-message' } }]) {
    let calls = 0;
    const send = createResendTransport(settings, { http: { async post() {
      calls++; if (response === null) throw new Error('private-key-and-message'); return response;
    } } });
    await assert.rejects(send(message), error => error.code === 'EMAIL_UNCONFIRMED' && !error.message.includes('private'));
    assert.equal(calls, 1);
  }
});
