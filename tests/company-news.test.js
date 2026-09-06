'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { newsSearchTerm, parseCompanyNews } = require('../src/companyNews');

test('company news search prefers an explicit query and builds a useful fallback', () => {
  assert.equal(newsSearchTerm({ query: '  Tata Steel company  ', simple: 'Ignored' }), 'Tata Steel company');
  assert.equal(newsSearchTerm({ stock: 'DEMO.NS', simple: 'Demo Limited', aliases: ['Demo Ltd'] }),
    '"Demo Limited" OR "Demo Ltd" OR "DEMO"');
});

test('company news parser normalizes sources and removes duplicate headlines', () => {
  const xml = `<?xml version="1.0"?><rss><channel>
    <item><title>Company wins a material order - Business Daily</title><pubDate>Sat, 05 Sep 2026 10:00:00 GMT</pubDate><link>https://example.com/a</link></item>
    <item><title>Company wins a material order - Other Source</title><link>https://example.com/b</link></item>
    <item><title>Short - Source</title></item>
  </channel></rss>`;
  assert.deepEqual(parseCompanyNews(xml), [{
    title: 'Company wins a material order', source: 'Business Daily',
    published_at: 'Sat, 05 Sep 2026 10:00:00 GMT', link: 'https://example.com/a',
  }]);
});
