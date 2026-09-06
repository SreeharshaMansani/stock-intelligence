'use strict';

const axios = require('axios');
const { XMLParser } = require('fast-xml-parser');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';

function text(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') return value.__cdata || value._ || value['#text'] || '';
  return String(value);
}

function newsSearchTerm(stockConfig) {
  if (stockConfig.query?.trim()) return stockConfig.query.trim();
  const names = [stockConfig.simple, ...(stockConfig.aliases || []), stockConfig.stock?.replace(/\.(NS|BO)$/i, '')]
    .map(value => String(value || '').trim()).filter(Boolean);
  return [...new Set(names)].map(value => `"${value.replace(/"/g, '')}"`).join(' OR ');
}

function parseCompanyNews(xml, limit = 8) {
  if (!xml) return [];
  const parser = new XMLParser({ ignoreAttributes: false, cdataPropName: '__cdata' });
  const raw = parser.parse(xml)?.rss?.channel?.item || [];
  const items = Array.isArray(raw) ? raw : [raw];
  const seen = new Set();
  return items.map(item => {
    const rawTitle = text(item.title).trim();
    const separator = rawTitle.lastIndexOf(' - ');
    const title = separator > 0 ? rawTitle.slice(0, separator).trim() : rawTitle;
    return {
      title,
      source: separator > 0 ? rawTitle.slice(separator + 3).trim() : 'Google News',
      published_at: text(item.pubDate).trim() || null,
      link: text(item.link).trim() || null,
    };
  }).filter(item => {
    const key = item.title.toLowerCase();
    if (item.title.length < 15 || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, limit);
}

async function fetchCompanyNews(stockConfig) {
  const term = newsSearchTerm(stockConfig);
  if (!term) return { articles: [], diagnostic: 'Company news: no search name configured' };
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(`(${term}) when:2d`)}&hl=en-IN&gl=IN&ceid=IN:en`;
  try {
    const response = await axios.get(url, {
      headers: { 'User-Agent': UA, Accept: 'application/rss+xml, application/xml, text/xml' },
      responseType: 'text', timeout: 25000,
    });
    return { articles: parseCompanyNews(response.data), diagnostic: null };
  } catch (error) {
    return { articles: [], diagnostic: `Company news: ${error.response?.status ? `HTTP ${error.response.status}` : (error.code || 'network error')}` };
  }
}

module.exports = { newsSearchTerm, parseCompanyNews, fetchCompanyNews };
