'use strict';

const axios = require('axios');
const { getConfig } = require('./config');

const TAVILY_URL = 'https://api.tavily.com/search';


async function searchWeb(query, options = {}) {
  const apiKey = getConfig('TAVILY_API_KEY');
  if (!apiKey) {
    return [];
  }

  try {
    const res = await axios.post(TAVILY_URL, {
      api_key: apiKey,
      query,
      search_depth: 'basic',
      max_results: options.maxResults || 3,
      days: 2,
    }, {
      timeout: 15000,
    });

    const results = res.data?.results || [];
    return results.map(r => ({
      title: r.title || '',
      url: r.url || '',
      content: (r.content || '').slice(0, 300),
    }));
  } catch (err) {
    console.warn(`[Search] Tavily search failed for "${query}":`, err.message);
    return [];
  }
}


async function fetchExposureNews(exposureTerms) {
  const apiKey = getConfig('TAVILY_API_KEY');
  if (!apiKey || !exposureTerms || exposureTerms.length === 0) {
    return '';
  }

  const seenUrls = new Set();
  const lines = [];

  for (const term of exposureTerms.slice(0, 5)) { // cap at 5 terms to control API usage
    const results = await searchWeb(`${term} latest news`, { maxResults: 2 });
    for (const r of results) {
      if (seenUrls.has(r.url)) continue;
      seenUrls.add(r.url);
      lines.push(`  - [${term}] ${r.title}: ${r.content}`);
    }
  }

  return lines.length > 0
    ? 'EXPOSURE FACTOR NEWS (Tavily Web Search):\n' + lines.join('\n')
    : '';
}

module.exports = { searchWeb, fetchExposureNews };
