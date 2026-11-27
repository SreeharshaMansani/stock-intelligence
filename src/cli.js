'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { run } = require('../index');
const { closeClient } = require('./mongoClient');
const { loadOwnerWatchlist } = require('./watchlist');

const USAGE = 'Usage: node index.js --now | --dry-run | --now --test | --help';

async function main(args = [], { execute = run } = {}) {
  const [command, option] = args;
  if (!args.length || (args.length === 1 && command === '--help')) {
    console.log(USAGE);
    console.log('--now --test sends a real test email. Manage the watchlist at /watchlist.');
    return;
  }
  const dryRun = args.length === 1 && command === '--dry-run';
  const runNow = args.length === 1 && command === '--now';
  const test = args.length === 2 && command === '--now' && option === '--test';
  if (!dryRun && !runNow && !test) throw new Error(USAGE);

  const testRunId = test ? randomUUID() : null;
  try {
    const user = await loadOwnerWatchlist();
    const result = await execute(user, { dryRun, testRunId, emailEnabled: !dryRun });
    archiveReport(result, dryRun ? '_preview' : test ? `_test_${testRunId}` : '');
    return result;
  } finally {
    await closeClient();
  }
}

function archiveReport(result, suffix) {
  const directory = path.resolve(__dirname, '../reports');
  const filename = path.join(directory, `report_${result.date}${suffix}`);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(`${filename}.html`, result.reportHtml, 'utf8');
  fs.writeFileSync(`${filename}.json`, JSON.stringify(result, null, 2), 'utf8');

  console.log(`[Pipeline] ${result.status}; delivery: ${result.delivery.status}`);
  console.log(`Local report: ${filename}.html`);
}
module.exports = { main };
