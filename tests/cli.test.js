'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { main, archiveReport } = require('../src/cli');
const result = { date: '2026-11-16', stored: true, delivery: { status: 'SENT' }, reportHtml: '<p>Approved</p>', reportJson: { companies: [] } };

test('CLI preserves dry-run, immediate run, help and isolated real-email test modes', async () => {
  const calls = [], logger = { log() {} }, execute = async options => { calls.push(options); return result; };
  const archives = [], archive = (_value, options) => { archives.push(options); return 'preview.html'; };
  const dependencies = { execute, archive, logger };
  await main(['--help'], dependencies);
  await assert.rejects(main(['--unknown'], dependencies), /Unknown/);
  await assert.rejects(main(['--dry-run', '--test'], dependencies), /cannot be combined/);
  assert.equal(calls.length, 0);
  await main(['--dry-run'], dependencies);
  await main(['--now'], dependencies);
  await main(['--now', '--test'], dependencies);
  await main(['--now', '--test'], dependencies);
  assert.deepEqual(calls[0], { dryRun: true, testRunId: null, emailEnabled: false });
  assert.deepEqual(calls[1], { dryRun: false, testRunId: null, emailEnabled: true });
  assert.equal(calls[2].emailEnabled, true);
  assert.match(calls[2].testRunId, /^[a-f0-9-]{36}$/);
  assert.notEqual(calls[2].testRunId, calls[3].testRunId);
  assert.equal(archives[0].suffix, '_preview'); assert.equal(archives[1].suffix, '');
  assert.equal(archives[2].suffix, `_test_${calls[2].testRunId}`);
});

test('local preview archive contains HTML and structured diagnostics without temporary leftovers', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stock-report-test-'));
  try {
    const file = archiveReport(result, { directory, suffix: '_preview' });
    assert.equal(fs.readFileSync(file, 'utf8'), result.reportHtml);
    assert.deepEqual(JSON.parse(fs.readFileSync(file.replace(/\.html$/, '.json'), 'utf8')), result);
    // Rewriting a preview is supported on Windows too.
    archiveReport(result, { directory, suffix: '_preview' });
    assert.deepEqual(fs.readdirSync(directory).sort(), ['report_2026-11-16_preview.html', 'report_2026-11-16_preview.json']);
    assert.throws(() => archiveReport(result, { directory, suffix: '../escape' }), /Invalid/);
  } finally {
    // Only remove files created inside this test's verified temporary directory.
    for (const name of fs.readdirSync(directory)) {
      const file = path.resolve(directory, name);
      assert.equal(path.dirname(file), path.resolve(directory)); fs.unlinkSync(file);
    }
    fs.rmdirSync(directory);
  }
});
