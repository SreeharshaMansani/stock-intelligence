'use strict';
function plainText(value) {
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return String(value || '').replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (match, entity) => {
      if (!entity.startsWith('#')) return entities[entity.toLowerCase()];
      const point = /^#x/i.test(entity) ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : match;
    }).replace(/\s+/g, ' ').trim();
}
function safeUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      url.hostname.includes('.') && !/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(url.hostname);
  } catch { return false; }
}
function names(config) {
  return [config.simple, ...(config.aliases || []), config.stock?.replace(/\.(NS|BO)$/i, '')]
    .map(v => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+(ltd|limited)$/, '').trim())
    .filter(v => v.length >= 4);
}
function relevant(title, config) {
  const candidate = ` ${String(title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;
  return names(config).some(name => candidate.includes(` ${name} `)) &&
    !/\b(stocks to buy|top picks|buy or sell|stock tips)\b/i.test(title);
}
function newsKey(title) {
  return String(title).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}
function selectCompanyNews(candidates, config, now = Date.now()) {
  const selected = [], seen = new Set();
  for (const item of candidates || []) {
    const date = Date.parse(item.published_at);
    // Date.parse normalizes impossible ISO dates (for example, February 30).
    const calendarDay = typeof item.published_at === 'string' ? /^\d{4}-\d{2}-\d{2}/.exec(item.published_at)?.[0] : null;
    const key = newsKey(item.title);
    if (!key || seen.has(key) || !Number.isFinite(date) || date > now + 3600000 ||
      now - date > 3 * 86400000 || !safeUrl(item.link) || !relevant(item.title, config)) continue;
    if (calendarDay && new Date(calendarDay).toISOString().slice(0, 10) !== calendarDay) continue;
    seen.add(key);
    const summary = String(item.summary || '').trim();
    selected.push({ article_id: `${config.stock}:A${selected.length + 1}`, company_id: config.stock,
      title: item.title, source: item.source, published_at: item.published_at,
      link: item.link, text: summary ? `${item.title}. ${summary}` : item.title,
      other_company_ids: (config.peers || []).filter(peer => peer.stock !== config.stock && relevant(item.title, peer)).map(peer => peer.stock),
      access: summary ? 'API_SUMMARY' : 'HEADLINE_ONLY' });
    if (selected.length === 3) break;
  }
  return selected;
}
module.exports = { safeUrl, selectCompanyNews, plainText };
