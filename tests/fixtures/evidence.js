'use strict';
// Synthetic evidence for payload-size and citation-preservation checks; no provider calls.
function sampleStocks(count = 10) {
  return Array.from({ length: count }, (_, index) => {
    const stock = `DEMO${index + 1}.NS`, name = `Demo Company ${index + 1}`;
    const facts = ['TotalRevenue', 'NetIncome', 'TotalDebt', 'TotalEquity', 'CashfromOperatingActivities']
      .flatMap((metric, metricIndex) => ['2026-03-31', '2025-03-31'].map((period, periodIndex) => {
        const value = 1000 + metricIndex * 100 - periodIndex * 100;
        return { company_id: stock, evidence_id: `${stock}:F${metricIndex * 2 + periodIndex + 1}`, metric, value,
          period, unit: 'UNSPECIFIED', source: 'IndianAPI', link: 'https://indianapi.in/documentation/indian-stock-market',
          text: `Annual period ending ${period}: ${metric} = ${value} (provider units unspecified; do not label as rupees, crore, lakh or a percentage).` };
      }));
    return { stock, full_name: name, instrument_type: 'EQUITY',
      trading: { source: 'IndianAPI historical daily price', price: 100, daily_change_pct: 1,
        five_session_change_pct: 2, session: '2026-11-13', session_status: 'LATEST_AVAILABLE' },
      financials: { status: 'AVAILABLE', source: 'IndianAPI', facts, warnings: [] },
      company_news: Array.from({ length: 3 }, (_, n) => {
        const title = `${name} announces project update ${n + 1}`;
        return { company_id: stock, article_id: `${stock}:A${n + 1}`, title,
          text: `${title}. The company provided an update on its manufacturing project and its scheduled review.`,
          source: 'example.com', link: `https://example.com/markets/${stock}/project-update-${n + 1}`,
          published_at: '2026-11-13', access: 'API_SUMMARY', other_company_ids: [] };
      }), upcoming_events: [{ company_id: stock, event_id: `${stock}:E1`, date: '2026-11-20', label: 'Board meeting',
        text: 'Board meeting on 2026-11-20.', source: 'IndianAPI corporate actions',
        link: 'https://indianapi.in/documentation/indian-stock-market' }],
    };
  });
}
module.exports = { sampleStocks };
