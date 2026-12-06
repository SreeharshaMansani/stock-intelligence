'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { stock, JSONAfter, draftFor, verdictFor } = require('./fixtures/pipeline-data');
const { prepareStocks } = require('../src/reportInsights');
const { buildEvidencePrompt, validateReview, assembleReport } = require('../src/evidenceReview');
const { generateReviewedReport, validateReviewer, LLM_ATTEMPT_LIMIT } = require('../src/reviewLoop');
const { renderReportHtml } = require('../src/reportHtml');
const { createMemoryStateStore, createMongoStateStore } = require('../src/runtimeState');
const { memoryDb } = require('./fixtures/memory-db');
const { createRequestBudget } = require('../src/requestBudget');

test('a rejected price cannot return unchanged as an unreviewed final correction', async () => {
  const stocks = prepareStocks([stock('ABC.NS', 101)]);
  const result = await generateReviewedReport(stocks, {
    generate: async prompt => JSON.stringify(draftFor(prompt, () => 'The verified price is 9999.')),
    review: async prompt => JSON.stringify(verdictFor(prompt, () => [{ field: 'review', reason: 'Wrong price' }])),
  });
  assert.deepEqual(result.calls, { generation: 4, review: 3 });
  assert.equal(result.reviews[0].status, 'NOT_ACCEPTED');
  assert.doesNotMatch(JSON.stringify(result) + assembleReport(stocks, result.reviews) +
    renderReportHtml(stocks, result.reviews, '2026-11-20'), /9999/);
});

test('50 news-heavy stocks fit across bounded writer and reviewer requests', async () => {
  const stocks = prepareStocks(Array.from({ length: 50 }, (_, i) => {
    const row = stock('NAME' + i + '.NS');
    row.company_news = [1, 2, 3].map(n => ({ company_id: row.stock, article_id: 'A' + n,
      link: 'https://example.test/news', text: 'x'.repeat(1000) }));
    return row;
  }));
  const limit = 120000;
  assert.ok(buildEvidencePrompt({ stocks }).prompt.length > limit);
  const inputs = [];
  const result = await generateReviewedReport(stocks, {
    checkInput(input) {
      if (input.length > limit) throw Object.assign(new Error('Too long'), { code: 'INPUT_LIMIT' });
    },
    generate: async prompt => { inputs.push(prompt.length); return JSON.stringify(draftFor(prompt)); },
    review: async prompt => { inputs.push(prompt.length); return JSON.stringify(verdictFor(prompt)); },
  });
  assert.ok(inputs.every(size => size <= limit));
  assert.ok(inputs.length > 2 && inputs.length <= LLM_ATTEMPT_LIMIT);
  assert.equal(result.status, 'APPROVED');
  assert.deepEqual(result.reviews.map(row => row.company_id), stocks.map(row => row.stock));
});

test('accepted companies are left untouched while rejected companies are rewritten and reviewed', async () => {
  const stocks = prepareStocks([stock('TWO.NS'), stock('ONE.NS')]);
  const db = memoryDb();
  db.client = { withSession: async operation => operation({ withTransaction: async transaction => transaction() }) };
  const store = await createMongoStateStore({ db });
  const writerLists = [];
  const reviewerLists = [];
  const result = await generateReviewedReport(stocks, {
    store,
    trackReviewerHandoffs: true,
    async generate(prompt) {
      const draft = draftFor(prompt);
      writerLists.push(draft.companies.map(row => row.company_id));
      return JSON.stringify(draft);
    },
    async review(prompt) {
      const input = JSONAfter(prompt, 'REVIEW_INPUT_JSON');
      reviewerLists.push(input.candidate.companies.map(row => row.company_id).sort());
      assert.deepEqual(input.evidence.map(row => row.company_id).sort(),
        input.candidate.companies.map(row => row.company_id).sort());
      return JSON.stringify(verdictFor(prompt, row =>
        reviewerLists.length === 1 && row.company_id === 'TWO.NS' ? [{ field: 'review', reason: 'Clarify price' }] : []));
    },
  });
  assert.deepEqual(writerLists, [['ONE.NS', 'TWO.NS'], ['TWO.NS']]);
  assert.deepEqual(reviewerLists, writerLists);
  assert.deepEqual(result.reportJson.companies.map(row => row.company_id), ['TWO.NS', 'ONE.NS']);
  assert.deepEqual(result.calls, { generation: 2, review: 2 });
  assert.equal(result.status, 'APPROVED');
  const counters = db.collection('pipeline_counters');
  assert.deepEqual(await counters.findOne({ _id: 'reviewer_rejections_to_writer' }),
    { _id: 'reviewer_rejections_to_writer', count: 1 });
  await generateReviewedReport(stocks, { store, trackReviewerHandoffs: true, generate: assert.fail, review: assert.fail });
  assert.equal((await counters.findOne({ _id: 'reviewer_rejections_to_writer' })).count, 1);
});

test('the seventh call publishes valid corrections and omits invalid prose in every report format', async () => {
  const stocks = prepareStocks([stock('GOOD.NS', 101), stock('BAD.NS', 202), stock('FIX.NS', 303)]);
  const rejected = 'This rejected sentence should never appear in the completed report.';
  const corrected = 'Final correction reports the verified price of 303.';
  const store = createMemoryStateStore();
  let writes = 0;
  const result = await generateReviewedReport(stocks, {
    store,
    generate: async prompt => {
      writes++;
      const draft = draftFor(prompt, company => company.company_id === 'GOOD.NS' ? 'Verified market direction.'
        : writes === 4 && company.company_id === 'FIX.NS' ? corrected : rejected);
      if (writes === 4) {
        draft.companies.find(company => company.company_id === 'BAD.NS').review[0].evidence[0].value = 999;
      }
      return JSON.stringify(draft);
    },
    review: async prompt => JSON.stringify(verdictFor(prompt, row =>
      row.company_id !== 'GOOD.NS' ? [{ field: 'review', reason: 'Remove ' + rejected }] : [])),
  });
  assert.equal(result.status, 'PARTIAL');
  assert.deepEqual(result.calls, { generation: 4, review: 3 });
  assert.deepEqual(result.attempts.map(attempt => attempt.role),
    ['generation', 'review', 'generation', 'review', 'generation', 'review', 'generation']);
  assert.deepEqual(result.reportJson.companies.map(({ accepted }) => accepted), [true, false, false]);
  assert.deepEqual(result.reportJson.companies[1].review, []);
  assert.equal(result.reportJson.companies[2].finalCorrection, true);
  assert.equal(result.reportJson.companies[2].review[0].text, corrected);
  const reportText = assembleReport(stocks, result.reviews);
  const html = renderReportHtml(stocks, result.reviews, '2026-11-20');
  assert.doesNotMatch(JSON.stringify(result), /This rejected sentence/);
  assert.doesNotMatch(html + reportText, /This rejected sentence/);
  assert.match(html, /Analysis unavailable for this report/);
  assert.match(reportText, /Analysis unavailable for this report/);
  assert.doesNotMatch(html + reportText, /AI review|reviewer approval|AI analysis not approved/);
  assert.match(html, /₹202/);
  assert.match(html, /Verified market direction/);
  assert.ok(html.includes(corrected) && reportText.includes(corrected));
  assert.match(html, /Preliminary analysis/);
  assert.match(reportText, /Preliminary analysis/);
  const cached = await generateReviewedReport(stocks, { store, generate: assert.fail, review: assert.fail });
  assert.equal(cached.cached, true);
  assert.deepEqual(cached.reportJson, result.reportJson);
});

test('only structurally valid drafts reach review, even when writer rows arrive out of order', async () => {
  const stocks = prepareStocks([stock('TWO.NS', 202), stock('ONE.NS', 101)]);
  const writerLists = [], reviewerLists = [];
  const result = await generateReviewedReport(stocks, {
    async generate(prompt) {
      const draft = draftFor(prompt);
      writerLists.push(draft.companies.map(row => row.company_id));
      if (writerLists.length === 1) {
        draft.companies[0].review[0].evidence[0].value = 999;
      } else {
        const [correction] = JSONAfter(prompt, 'CORRECTION_JSON');
        assert.equal(correction.company_id, 'ONE.NS');
        assert.equal(correction.draft, null);
        assert.ok(correction.issues.length > 0);
      }
      return JSON.stringify({ companies: draft.companies.reverse() });
    },
    async review(prompt) {
      const { candidate } = JSONAfter(prompt, 'REVIEW_INPUT_JSON');
      reviewerLists.push(candidate.companies.map(row => row.company_id));
      return JSON.stringify(verdictFor(prompt));
    },
  });
  assert.deepEqual(writerLists, [['ONE.NS', 'TWO.NS'], ['ONE.NS']]);
  assert.deepEqual(reviewerLists, [['TWO.NS'], ['ONE.NS']]);
  assert.deepEqual(result.calls, { generation: 2, review: 2 });
  assert.equal(result.status, 'APPROVED');
  assert.deepEqual(result.reportJson.companies.map(row => [row.company_id, row.review[0].evidence[0].value]),
    [['TWO.NS', 202], ['ONE.NS', 101]]);
});

test('invalid writer JSON exhausts only the writer budget and never reaches review', async () => {
  const result = await generateReviewedReport(prepareStocks([stock('ONE.NS')]), {
    generate: async () => 'This is not JSON.', review: assert.fail,
  });
  assert.deepEqual(result.calls, { generation: 4, review: 0 });
  assert.equal(result.status, 'PARTIAL');
  assert.equal(result.reportJson.companies[0].accepted, false);
  assert.deepEqual(result.reportJson.companies[0].review, []);
});

test('a malformed reviewer reply reuses the same draft and requires explicit approval', async () => {
  const stocks = prepareStocks([stock('ONE.NS')]);
  let drafts = 0, reviews = 0, candidate;
  const result = await generateReviewedReport(stocks, {
    async generate(prompt) { drafts++; return JSON.stringify(draftFor(prompt)); },
    async review(prompt) {
      const current = JSONAfter(prompt, 'REVIEW_INPUT_JSON').candidate;
      if (++reviews === 1) {
        candidate = current;
        return JSON.stringify({ companies: [] });
      }
      assert.deepEqual(current, candidate);
      return JSON.stringify(verdictFor(prompt));
    },
  });
  assert.deepEqual([drafts, reviews, result.status], [1, 2, 'APPROVED']);
  assert.equal(result.attempts[1].error, 'INVALID_REVIEWER_RESPONSE');
  assert.throws(() => validateReviewer('{"companies":[{"company_id":"OTHER.NS","accepted":true,"issues":[]}]}', stocks));
  assert.throws(() => validateReviewer('{"companies":[{"company_id":"ONE.NS","accepted":false,"issues":[]}]}', stocks));
  const twoStocks = [...stocks, stock('TWO.NS')];
  const verdict = company_id => ({ company_id, accepted: true, issues: [] });
  assert.throws(() => validateReviewer(JSON.stringify({ companies: [verdict('ONE.NS'), verdict('ONE.NS')] }), twoStocks));
  const reversed = { companies: [verdict('TWO.NS'), verdict('ONE.NS')] };
  assert.deepEqual(validateReviewer(JSON.stringify(reversed), twoStocks), reversed);
});

test('reviewer cooldown resumes the saved draft and counters without another writer call', async () => {
  const stocks = prepareStocks([stock('TWO.NS'), stock('ONE.NS')]);
  let time = Date.parse('2026-11-20T06:00:00Z');
  const now = () => time;
  const backing = createMemoryStateStore({ now });
  let saved, candidate;
  const store = { ...backing, async set(key, value, ttl) {
    await backing.set(key, value, ttl);
    saved = structuredClone(value);
  } };
  const budget = () => createRequestBudget({ limit: LLM_ATTEMPT_LIMIT, now, sleep: assert.fail });
  await assert.rejects(generateReviewedReport(stocks, {
    store, now, budget: budget(),
    generate: async prompt => JSON.stringify(draftFor(prompt)),
    async review(prompt) {
      candidate = JSONAfter(prompt, 'REVIEW_INPUT_JSON').candidate;
      assert.deepEqual(saved.calls, { generation: 1, review: 1 });
      assert.ok(saved.companies.every(company => company.needsReview && company.draft));
      throw Object.assign(new Error('Rate limited'), { response: { status: 429, headers: { 'retry-after': '120' } } });
    },
  }), { code: 'AI_PENDING', reason: 'PROVIDER_RATE_LIMIT', retryAt: time + 120000 });

  await assert.rejects(generateReviewedReport(stocks, {
    store, now, budget: budget(), generate: assert.fail, review: assert.fail,
  }), { code: 'AI_PENDING', retryAt: time + 120000 });
  time += 120000;
  const resumed = await generateReviewedReport(stocks, {
    store, now, budget: budget(), generate: assert.fail,
    async review(prompt) {
      assert.deepEqual(JSONAfter(prompt, 'REVIEW_INPUT_JSON').candidate, candidate);
      assert.deepEqual(saved.calls, { generation: 1, review: 2 });
      return JSON.stringify({ companies: verdictFor(prompt).companies.reverse() });
    },
  });
  assert.equal(resumed.status, 'APPROVED');
  assert.deepEqual(resumed.calls, { generation: 1, review: 2 });
  const cached = await generateReviewedReport([...stocks].reverse(), { store, now, generate: assert.fail, review: assert.fail });
  assert.equal(cached.cached, true);
  assert.equal(cached.analysisId, resumed.analysisId);
  assert.deepEqual(cached.reportJson.companies.map(row => row.company_id), ['ONE.NS', 'TWO.NS']);
});

test('a failed attempt reservation stops before any provider call', async () => {
  await assert.rejects(generateReviewedReport(prepareStocks([stock('ONE.NS')]), {
    store: { get: async () => null, set: async () => { throw new Error('Database unavailable'); } },
    generate: assert.fail, review: assert.fail,
  }), { code: 'STATE_UNAVAILABLE' });
});

test('writer transport retries consume the durable attempt budget across a restart', async () => {
  const stocks = prepareStocks([stock('ONE.NS')]);
  const store = createMemoryStateStore();
  const freshBudget = () => createRequestBudget({ limit: LLM_ATTEMPT_LIMIT, sleep: async () => {} });
  let attempts = 0;
  await assert.rejects(generateReviewedReport(stocks, {
    store, budget: freshBudget(),
    async generate() {
      attempts++;
      throw Object.assign(new Error('Temporary failure'), { response: { status: 503 } });
    },
    review: assert.fail,
  }), { code: 'AI_PENDING' });
  assert.equal(attempts, 2);
  const resumed = await generateReviewedReport(stocks, {
    store, budget: freshBudget(),
    async generate(prompt) { attempts++; return JSON.stringify(draftFor(prompt)); },
    review: async prompt => JSON.stringify(verdictFor(prompt)),
  });
  assert.equal(attempts, 3);
  assert.deepEqual(resumed.calls, { generation: 3, review: 1 });
  const cached = await generateReviewedReport(stocks, { store, generate: assert.fail, review: assert.fail });
  assert.equal(cached.cached, true);
  assert.deepEqual(cached.reportJson, resumed.reportJson);
});

test('cross-company proof and invented market values fail deterministic validation', () => {
  const stocks = prepareStocks([stock('ONE.NS'), stock('TWO.NS', 202)]);
  const { prompt } = buildEvidencePrompt({ stocks });
  const draft = draftFor(prompt);
  draft.companies[0].review[0].evidence = [{ field: 'price', value: 202 }, { financial_id: 'TWO.NS:F1', quote: 'invented quote with no source' }];
  const reviews = validateReview(draft, stocks);
  assert.equal(reviews[0].status, 'REJECTED');
  assert.equal(reviews[0].errors.length, 1);
  assert.equal(reviews[0].claims, null);
  assert.equal(reviews[1].status, 'VALIDATED');
});

test('missing source entries leave the company’s valid citations usable', () => {
  const article_id = 'ONE.NS:A1';
  const quote = 'Quarterly revenue increased by five percent.';
  const stocks = [{ ...stock('ONE.NS'), company_news: [null, {
    article_id, company_id: 'ONE.NS', text: quote, link: 'https://example.com/news',
  }] }];
  const { prompt, evidence } = buildEvidencePrompt({ stocks });
  assert.deepEqual(evidence[0].articles.map(article => article.article_id), [article_id]);
  const draft = draftFor(prompt);
  draft.companies[0].news = [{ text: quote, evidence: [{ article_id, quote }] }];
  const [review] = validateReview(draft, stocks);
  assert.equal(review.status, 'VALIDATED');
  assert.equal(review.sources[0].article_id, article_id);
});
