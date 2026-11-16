'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { generateReviewedReport, validateReviewer } = require('../src/reviewLoop');
const { prepareStocks } = require('../src/reportInsights');
const { createMemoryStateStore } = require('../src/runtimeState');
const { createRequestBudget } = require('../src/requestBudget');
const stocks = [{ stock: 'DEMO.NS', trading: { price: 100, daily_change_pct: 1, five_session_change_pct: 2 }, company_news: [] }];
const draft = JSON.stringify({ companies: [{ company_id: 'DEMO.NS', review: [
  { text: 'Latest price was 100.', evidence: [{ field: 'price', value: 100 }] }], news: [], catalysts: [], watch_out_for: [] }] });
const approve = '{"approved":true,"issues":[]}';
const reject = JSON.stringify({ approved: false, issues: [{ company_id: 'DEMO.NS', field: 'review', reason: 'Remove unsupported inference' }] });

test('AI reviewer catches an unsupported figure, then approves the corrected draft', async () => {
  const prompts = []; let reviews = 0;
  const unsupported = JSON.parse(draft);
  unsupported.companies[0].review[0].text = 'Latest price was 999.';
  const result = await generateReviewedReport(stocks, {
    generate: async prompt => { prompts.push(prompt); return prompts.length === 1 ? JSON.stringify(unsupported) : draft; },
    review: async prompt => {
      const { evidence, candidate } = JSON.parse(prompt.split('REVIEW_INPUT_JSON:\n')[1]);
      assert.equal(evidence[0].market.price, 100);
      assert.equal(candidate.companies[0].review[0].text, ++reviews === 1 ? 'Latest price was 999.' : 'Latest price was 100.');
      return reviews === 1 ? reject : approve;
    } });
  assert.equal(result.attempts.length, 2);
  assert.deepEqual(result.attempts.map(attempt => attempt.stage), ['review', 'review']);
  assert.equal(result.reviews[0].review, 'Latest price was 100.');
  assert.match(prompts[1], /Remove unsupported inference/);
  assert.equal(reviews, 2);
});

test('retry budget is shared by validation and semantic review', async () => {
  let generated = 0, reviewed = 0;
  await assert.rejects(generateReviewedReport(stocks, { generate: async () => ++generated === 1 ? '```json\n{}\n```' : draft,
    review: async () => { reviewed++; return reject; } }), error => {
    assert.equal(error.code, 'REVIEW_EXHAUSTED'); assert.equal(error.attempts.length, 2); return true;
  });
  assert.equal(generated, 2); assert.equal(reviewed, 1);
});

test('malformed, inconsistent or foreign-company reviewer verdicts fail closed', async () => {
  for (const raw of ['not json', '{"approved":true}', '{"approved":false,"issues":[]}',
    reject.replace('DEMO.NS', 'OTHER.NS'), approve.replace('true', '"true"')]) {
    assert.throws(() => validateReviewer(raw, stocks));
    await assert.rejects(generateReviewedReport(stocks, { generate: async () => draft, review: async () => raw }));
  }
});

test('unavailable evidence may remain empty without inventing claims', async () => {
  const empty = JSON.stringify({ companies: [{ company_id: 'DEMO.NS', review: [], news: [], catalysts: [], watch_out_for: [] }] });
  const result = await generateReviewedReport([{ stock: 'DEMO.NS' }], { generate: async () => empty, review: async () => approve });
  assert.equal(result.reviews[0].status, 'INSUFFICIENT');
});

test('overlong JSON cannot be approved while the renderer silently shortens it', async () => {
  const long = JSON.parse(draft);
  long.companies[0].review = Array.from({length:4},()=>long.companies[0].review[0]);
  let reviewed=0;
  await assert.rejects(generateReviewedReport(stocks,{generate:async()=>JSON.stringify(long),review:async()=>{reviewed++;return approve;}}),
    error=>{assert.match(error.attempts[0].issues[0].reason,/at most 3 claims/);return true;});
  assert.equal(reviewed,0);
});

test('invalid generator schemas and optional sections never reach the reviewer', async () => {
  const mutations = [
    value => { value.extra = true; },
    value => { value.companies.push(structuredClone(value.companies[0])); },
    value => { value.companies[0].company_id = 'OTHER.NS'; },
    value => { value.companies[0].extra = true; },
    ...['review', 'news', 'catalysts', 'watch_out_for'].flatMap(field => [
      value => { delete value.companies[0][field]; },
      value => { value.companies[0][field] = null; },
      value => { value.companies[0][field] = [{ text: 'Unverified claim', evidence: [null] }]; },
    ]),
  ];
  for (const mutate of mutations) {
    const value = JSON.parse(draft); mutate(value);
    let generated = 0, reviewed = 0;
    await assert.rejects(generateReviewedReport(stocks, {
      generate: async () => { generated++; return JSON.stringify(value); },
      review: async () => { reviewed++; return approve; },
    }), error => error.code === 'REVIEW_EXHAUSTED');
    assert.equal(generated, 2);
    assert.equal(reviewed, 0);
  }
});

test('cleaning excludes foreign evidence and distinguishes price momentum from financial health', () => {
  const fact = { company_id: 'DEMO.NS', evidence_id: 'F1', text: 'Revenue = 100 for annual period.',
    metric: 'TotalRevenue', value: 100, period: '2026-03-31', unit: 'UNSPECIFIED', link: 'https://example.com/data' };
  const [result] = prepareStocks([{ ...stocks[0], financials: { status: 'AVAILABLE', facts: [fact,
    { ...fact, evidence_id: 'F2', value: 120, period: '2025-03-31' }, { ...fact, evidence_id: 'F3', company_id: 'OTHER.NS' }] } }]);
  assert.equal(result.financials.facts.length, 2);
  assert.equal(result.insights.price_momentum, 'STRENGTHENING');
  assert.equal(result.insights.financial_observations[0].direction, 'DECREASED');
  assert.equal(result.insights.financial_health.status, 'NOT_ASSESSED');
  assert.equal(prepareStocks([{ stock: 'X', trading: { price: NaN } }])[0].trading.price, null);
});

test('saved draft survives review failure and approved analysis is reused without any LLM call', async () => {
  const store = createMemoryStateStore(); let generated = 0, reviewed = 0;
  const generate = async () => { generated++; return draft; };
  let failure;
  await assert.rejects(generateReviewedReport(stocks, { store, generate,
    review: async () => { reviewed++; throw new Error('offline'); } }), error => {
    failure = error; return error.code === 'AI_PENDING';
  });
  assert.equal((await store.get(`analysis:${failure.analysisId}`)).stage, 'REVIEW');
  const result = await generateReviewedReport(stocks, { store, generate,
    review: async () => { reviewed++; return approve; } });
  assert.equal(result.analysisId, failure.analysisId);
  assert.equal(generated, 1); assert.equal(reviewed, 2);
  const cached = await generateReviewedReport(stocks, { store, generate: () => assert.fail('cached'), review: () => assert.fail('cached') });
  assert.equal(cached.cached, true);
  const changed = await generateReviewedReport(stocks, { store, context: { model: 'changed' }, generate, review: async () => approve });
  assert.notEqual(changed.analysisId, cached.analysisId); assert.equal(generated, 2);
});

test('transport retry plus correction cannot exceed four calls and resumes at the pending reviewer', async () => {
  const store = createMemoryStateStore(); let generated = 0, reviewed = 0;
  const budget = createRequestBudget({ limit: 4, sleep: async () => {}, random: () => 0 });
  await assert.rejects(generateReviewedReport(stocks, { store, budget,
    generate: async () => { if (++generated === 1) throw { response: { status: 503 } }; return draft; },
    review: async () => { reviewed++; return reject; } }), error => error.reason === 'REQUEST_BUDGET_EXHAUSTED');
  assert.equal(generated + reviewed, 4);
  const result = await generateReviewedReport(stocks, { store, generate: () => assert.fail('must resume reviewer'), review: async () => approve });
  assert.equal(result.attempts.length, 2);
});

test('long quota cooldown survives reruns without regenerating or reviewing too early', async () => {
  let time = 0; const store = createMemoryStateStore({ now: () => time });
  const options = { store, now: () => time, generate: async () => draft };
  await assert.rejects(generateReviewedReport(stocks, { ...options,
    review: async () => { throw { response: { status: 429, headers: { 'retry-after': '120' } } }; } }),
  error => error.code === 'AI_PENDING' && error.retryAt === 120000);
  await assert.rejects(generateReviewedReport(stocks, { ...options,
    generate: () => assert.fail('cooldown'), review: () => assert.fail('cooldown') }), error => error.code === 'AI_PENDING');
  time = 120001;
  const result = await generateReviewedReport(stocks, { ...options, generate: () => assert.fail('saved draft'), review: async () => approve });
  assert.equal(result.cached, false);
});

test('a rejected candidate does not spend more calls on an identical rerun', async () => {
  const store = createMemoryStateStore();
  await assert.rejects(generateReviewedReport(stocks, { store, generate: async () => draft, review: async () => reject }),
    error => error.code === 'REVIEW_EXHAUSTED');
  await assert.rejects(generateReviewedReport(stocks, { store, generate: () => assert.fail('rejected'), review: () => assert.fail('rejected') }),
    error => error.code === 'REVIEW_EXHAUSTED');
});

test('reordering identical company evidence reuses approval and maps reviews back to the requested order', async () => {
  const store = createMemoryStateStore();
  const companies = [...stocks, { stock: 'SECOND.NS', trading: { price: 200 } }];
  const output = JSON.parse(draft);
  output.companies.push({ company_id: 'SECOND.NS', review: [
    { text: 'Latest price was 200.', evidence: [{ field: 'price', value: 200 }] }], news: [], catalysts: [], watch_out_for: [] });
  const first = await generateReviewedReport(companies, { store, generate: async () => JSON.stringify(output), review: async () => approve });
  const second = await generateReviewedReport([...companies].reverse(), { store,
    generate: () => assert.fail('same evidence'), review: () => assert.fail('already reviewed') });
  assert.equal(second.cached, true); assert.equal(second.analysisId, first.analysisId);
  assert.equal(second.reviews[0].company_id, 'SECOND.NS');
  assert.equal(second.reviews[0].review, 'Latest price was 200.');
});
