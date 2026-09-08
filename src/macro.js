'use strict';

const axios = require('axios');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const NAME_MAP = {
  'BZ=F': 'Brent crude',
  'GC=F': 'Gold',
  'INR=X': 'USD/INR',
  '^TNX': 'US 10Y yield',
  '^NSEI': 'Nifty 50',
  '^BSESN': 'Sensex',
  '^GSPC': 'S&P 500',
  '^IXIC': 'Nasdaq',
};

async function fetchMacroMarkets() {
  const symbols = ['BZ=F', 'GC=F', 'INR=X', '^TNX', '^NSEI', '^BSESN', '^GSPC', '^IXIC'];
  const lines = [];

  try {
    await Promise.all(symbols.map(async symbol => {
      const label = NAME_MAP[symbol];
      try {
        const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`;
        const res = await axios.get(url, {
          headers: { 'User-Agent': UA, Accept: 'application/json' },
          timeout: 20000,
          validateStatus: () => true,
        });

        const result = res.data?.chart?.result?.[0];
        if (!result) return;

        const meta = result.meta || {};
        const closes = (result.indicators?.quote?.[0]?.close || []).filter(x => x != null);
        const price = meta.regularMarketPrice || closes[closes.length - 1] || 0;
        const prev = meta.previousClose || closes[closes.length - 2] || 0;

        if (!price) return;

        const pct = prev > 0 ? ((price / prev - 1) * 100) : 0;
        const sign = pct >= 0 ? '+' : '';
        const priceStr = ['USD/INR', 'Brent crude', 'Gold'].includes(label)
          ? price.toFixed(2)
          : Math.round(price).toLocaleString('en-IN');

        lines.push({
          symbol,
          label,
          text: `- ${label}: ${priceStr} (${sign}${pct.toFixed(2)}%)`
        });
      } catch (err) {
        console.warn(`[Macro Markets] Failed to fetch ${symbol}:`, err.message);
      }
    }));

    lines.sort((a, b) => symbols.indexOf(a.symbol) - symbols.indexOf(b.symbol));

    const macro_markets_text = lines.length
      ? 'MACRO MARKETS (latest close, 1-day % change):\n' + lines.map(l => l.text).join('\n')
      : 'Macro markets data unavailable today.';

    return { macro_markets_text, macro_status: lines.length ? 'ok' : 'empty' };
  } catch (err) {
    console.error('[Macro Markets] Error:', err.message);
    return { macro_markets_text: 'Macro markets data unavailable today.', macro_status: 'failed' };
  }
}

module.exports = { fetchMacroMarkets };
