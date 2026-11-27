'use strict';
// Explicit live check: costs provider calls, but never emails or writes to MongoDB.
const fs = require('node:fs');
const path = require('node:path');
const { run } = require('../index');
const { generateReport } = require('../src/llm');
const { loadOwnerWatchlist } = require('../src/watchlist');
const { closeClient } = require('../src/mongoClient');
const traces = [];
async function tracedLLM(prompt, options) {
  const stage = options.role;
  console.log(`[Live verification] ${stage} request ${traces.length + 1}`);
  const raw = await generateReport(prompt, options);
  traces.push({ stage, prompt, raw });
  return raw;
}
function record(result) {
  const directory = path.resolve(__dirname, '../.runtime');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'live-verification.json'), JSON.stringify({ checked_at: new Date().toISOString(), ...result, traces }, null, 2));
}
loadOwnerWatchlist().then(user => run(user, { dryRun: true, callLLM: tracedLLM })).then(result => {
  record({ ok: true, result });
  console.log(JSON.stringify({ ok: true, stored: result.stored, delivery: result.delivery,
    attempts: result.attempts, companyCount: result.reportJson.companies.length }));
}).finally(closeClient).catch(error => {
  const result = { ok: false, code: error.code || 'LIVE_RUN_FAILED', attempts: error.attempts || [] };
  record(result);
  console.error(JSON.stringify(result));
  process.exitCode = 1;
});
