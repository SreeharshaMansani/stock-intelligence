'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { run } = require('../index');

function archiveReport(result, { directory = path.resolve(__dirname, '../reports'), suffix = '' } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(result.date) || !/^[a-zA-Z0-9_-]*$/.test(suffix)) throw new Error('Invalid report archive filename');
  fs.mkdirSync(directory, { recursive: true });
  const base = path.join(directory, `report_${result.date}${suffix}`);
  for (const [extension, content] of [['html', result.reportHtml], ['json', JSON.stringify(result, null, 2)]]) {
    const destination = `${base}.${extension}`, temporary = `${destination}.${randomUUID()}.tmp`;
    try { fs.writeFileSync(temporary, content, 'utf8'); fs.renameSync(temporary, destination); }
    finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
  }
  return `${base}.html`;
}

async function main(args = [], { execute = run, archive = archiveReport, logger = console } = {}) {
  if (args.some(arg => !['--now', '--dry-run', '--test', '--help'].includes(arg))) throw new Error('Unknown command-line option');
  if (args.includes('--help')) { logger.log('node index.js --now | --dry-run | --now --test (sends a real test email)'); return; }
  const dryRun = args.includes('--dry-run'), test = args.includes('--test');
  if (dryRun && test) throw new Error('--test sends email and cannot be combined with --dry-run');
  const testRunId = test ? randomUUID() : null;
  const result = await execute({ dryRun, testRunId, emailEnabled: !dryRun });
  const preview = archive(result, { suffix: dryRun ? '_preview' : test ? `_test_${testRunId}` : '' });
  logger.log(`[Pipeline${test ? ' Test' : ''}] ${result.warnings?.length ? 'WARN' : 'PASS'}; delivery: ${result.delivery.status}`);
  logger.log(`Local report: ${preview}`);
  return result;
}
module.exports = { main, archiveReport };
