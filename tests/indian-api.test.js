'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fetchIndianCompany, financialEvidence, identityMatches, newsCandidates, priceEvidence, upcomingEvents } = require('../src/indianApi');
const { validateReview, buildEvidencePrompt } = require('../src/evidenceReview');
const { createMemoryStateStore } = require('../src/runtimeState');
const { createRequestBudget } = require('../src/requestBudget');
const config = { stock: 'INFY.NS', simple: 'Infosys' };
const now = Date.parse('2026-09-28');
function fixture() { return { companyName: 'Infosys', companyProfile: {exchangeCodeNse:'INFY',peerCompanyList:[{companyName:'Other',ROE:99}]},
  financials:[{Type:'Annual',EndDate:'2026-03-31',StatementDate:'2021-03-31',stockFinancialMap:{
    BAL:[{key:'TotalDebt',value:'0.00'},{key:'TotalEquity',value:'200'}],
    CAS:[{key:'CashfromOperatingActivities',value:'50'}],INC:[{key:'TotalRevenue',value:null}],
  }}],recentNews:[{headline:'Infosys announces a new company development',date:'2026-09-28',url:'/markets/story.html'}],
  stockCorporateActionData:{boardMeetings:[{companyName:'Infosys',boardMeetDate:'2026-10-23',purpose:'Quarterly Results & Interim Dividend'}]} }; }

test('snapshot and weekly ratio caches reduce calls without changing five-session calculations', async () => {
  let time = now, changed = false;
  const cache = createMemoryStateStore({ now: () => time }), calls = [];
  const env = { INDIAN_API_KEY: 'test' };
  const http = { get: async url => {
    calls.push(url);
    const stock = fixture(); if (changed) stock.financials[0].EndDate = '2026-06-30';
    return { data: url.endsWith('/stock') ? stock : url.endsWith('/historical_stats') ? { 'ROCE %': { 'Mar 2026': 40 } } :
      { datasets: [{ metric: 'Price', meta: { is_weekly: false }, values: [
        ['2026-09-21', 100], ['2026-09-22', 102], ['2026-09-23', 101], ['2026-09-24', 103], ['2026-09-25', 104], ['2026-09-28', 105],
      ] }] } };
  } };
  const collect = () => fetchIndianCompany(config, { now: time, env, http, cache });
  const first = await collect(); assert.equal(calls.length, 3);
  const repeat = await collect(); assert.equal(calls.length, 3);
  assert.deepEqual(repeat.trading, first.trading);
  assert.equal(repeat.trading.five_session_change_pct, 5);
  assert.equal(repeat.trading.daily_change_pct, 0.96);
  assert.ok(repeat.cache_info.every(row => row.status === 'CACHED'));
  time += 86400000;
  await collect(); assert.equal(calls.length, 5);
  assert.equal(calls.filter(url => url.endsWith('/historical_stats')).length, 1);
  time += 7 * 86400000;
  await collect(); assert.equal(calls.length, 8);
  time += 86400000; changed = true;
  await collect(); assert.equal(calls.length, 11); // Changed financials invalidate ratios early.
});

test('verified name fallback is reusable without repeating the failed ticker request', async () => {
  const cache = createMemoryStateStore(); let calls = 0;
  const options = { cache, now, env: { INDIAN_API_KEY: 'test' }, http: { get: async (url, options) => {
    calls++;
    if (url.endsWith('/stock')) return { data: options.params.name === 'INFY' ? { error: 'Stock not found' } : fixture() };
    if (url.endsWith('/historical_stats')) return { data: {} };
    return { data: { datasets: [{ metric: 'Price', meta: { is_weekly: false }, values: [['2026-09-28', 100]] }] } };
  } } };
  await fetchIndianCompany(config, options); assert.equal(calls, 4);
  await fetchIndianCompany(config, options); assert.equal(calls, 4);
});

test('identity errors are not cached and provider authentication stops later companies', async () => {
  const cache = createMemoryStateStore(); let calls = 0;
  const options = { cache, now, env: { INDIAN_API_KEY: 'test' }, http: { get: async () => {
    calls++; return { data: { ...fixture(), companyProfile: { exchangeCodeNse: 'OTHER' } } };
  } } };
  await fetchIndianCompany(config, options); await fetchIndianCompany(config, options);
  assert.equal(calls, 2);
  const budget = createRequestBudget({ limit: 10 }); calls = 0;
  const http = { get: async () => { calls++; throw { response: { status: 401 } }; } };
  await fetchIndianCompany(config, { ...options, budget, http });
  await fetchIndianCompany({ stock: 'OTHER.NS' }, { ...options, budget, http });
  assert.equal(calls, 1);
});

test('cache failures abort collection rather than spending calls on uncheckpointed data', async () => {
  await assert.rejects(fetchIndianCompany(config, { now, env: { INDIAN_API_KEY: 'test' },
    cache: { get: async () => { throw new Error('database unavailable'); } },
    http: { get: () => assert.fail('cache unavailable') } }), error => error.code === 'STATE_UNAVAILABLE');
});

test('one company uses only IndianAPI for news, financials, and daily prices', async()=>{
  const calls=[];
  const result=await fetchIndianCompany(config,{now,env:{INDIAN_API_KEY:'test-secret'},http:{get:async(url,options)=>{
    calls.push(url); assert.equal(options.headers['X-Api-Key'],'test-secret'); assert.equal(options.maxRedirects,0);
    if(url.endsWith('/stock')) assert.equal(options.params.name,'INFY');
    return {data:url.endsWith('/stock')?fixture():url.endsWith('/historical_stats')?{'ROCE %':{'Mar 2026':40,'Mar 2025':38}}:
      {datasets:[{metric:'Price',meta:{is_weekly:false},values:[['2026-09-21',100],['2026-09-22',102],['2026-09-23',101],['2026-09-24',103],['2026-09-25',104],['2026-09-28',105]]}]}};
  }}});
  assert.equal(calls.length,3); assert.equal(result.financials.status,'AVAILABLE');
  assert.equal(result.trading.five_session_change_pct,5);
  assert.equal(result.events[0].date,'2026-10-23');
  assert.equal(result.articles[0].link,'https://www.livemint.com/markets/story.html');
  assert.ok(!JSON.stringify(result).includes('test-secret'));
  assert.ok(!JSON.stringify(result.financials).includes('Other'));
  assert.ok(result.financials.facts.some(f=>f.text.includes('TotalDebt = 0')));
  assert.ok(!result.financials.facts.some(f=>f.text.includes('TotalRevenue')));
});

test('ticker lookup avoids ambiguous names; name fallback remains identity checked',async()=>{
  for(const [stock,simple] of [['SOTL.NS','Savita Oil Technologies'],['VEDL.NS','Vedanta']]) {
    const r=await fetchIndianCompany({stock,simple},{env:{INDIAN_API_KEY:'test'},now,http:{get:async(url,options)=>{
      if(url.endsWith('/stock')) { assert.equal(options.params.name,stock.split('.')[0]); return {data:{...fixture(),companyName:simple,companyProfile:{exchangeCodeNse:stock.split('.')[0]}}}; }
      return {data:{}};
    }}});
    assert.equal(r.diagnostic,null);
  }
  const lookups=[];
  const r=await fetchIndianCompany(config,{env:{INDIAN_API_KEY:'test'},now,http:{get:async(url,options)=>{
    if(!url.endsWith('/stock'))return {data:{}};
    lookups.push(options.params.name);
    return {data:lookups.length===1?{error:'Stock not found'}:fixture()};
  }}});
  assert.deepEqual(lookups,['INFY','Infosys']);assert.equal(r.diagnostic,null);
  const missing=await fetchIndianCompany(config,{env:{INDIAN_API_KEY:'test'},http:{get:async()=>({data:{error:'Stock not found'}})}});
  assert.equal(missing.diagnostic_code,'LOOKUP_FAILED');
});

test('ETF normalized identity accepts quote without inventing historical returns or corporate health',async()=>{
  const cfg={stock:'TATSILV.NS',simple:'Tata Silver ETF'};
  const data={companyName:'Tata Silver Exchange Traded Fund',companyProfile:{exchangeCodeNse:null},
    currentPrice:{NSE:'21.25',BSE:'21.27'},percentChange:'-0.56',stockTechnicalData:[{days:5,nsePrice:'22.28'}]};
  let calls=0;
  const r=await fetchIndianCompany(cfg,{env:{INDIAN_API_KEY:'test'},now,http:{get:async()=>{calls++;return {data};}}});
  assert.equal(calls,1);assert.equal(r.trading.price,21.25);assert.equal(r.trading.daily_change_pct,null);
  assert.equal(r.trading.five_session_change_pct,null);assert.equal(r.financials.status,'NOT_APPLICABLE');
  assert.equal(r.instrument_type,'ETF');
  assert.equal(identityMatches({...data,companyName:'Other Silver Exchange Traded Fund'},cfg),false);
  assert.equal(identityMatches({...data,companyProfile:{exchangeCodeNse:'OTHER'}},cfg),false);
  assert.equal(identityMatches({...data,companyProfile:{exchangeCodeBse:'OTHER'}},{...cfg,stock:'TATSILV.BO'}),false);
  const {prepareStocks}=require('../src/reportInsights');
  const [prepared]=prepareStocks([{stock:cfg.stock,instrument_type:r.instrument_type,financials:r.financials,trading:r.trading}]);
  assert.equal(prepared.insights.financial_health.status,'NOT_APPLICABLE');
  assert.equal(prepared.financials.status,'NOT_APPLICABLE');
});
test('upcoming dates use only confirmed future company actions',()=>{
  const source=fixture();
  source.stockCorporateActionData.boardMeetings.push({companyName:'Other',boardMeetDate:'2026-10-01',purpose:'Results'},
    {companyName:'Infosys',boardMeetDate:'2026-09-01',purpose:'Past meeting'},
    {companyName:'Infosys',boardMeetDate:'2026-10-02',dateOfAnnouncement:'2026-10-01',purpose:'Not yet announced'});
  const events=upcomingEvents(source,config,now);
  assert.equal(events.length,1);
  assert.match(events[0].text,/Quarterly Results/);
});
test('wrong company and failed authentication never supply financial/news evidence or leak errors',async()=>{
  assert.equal(identityMatches({...fixture(),companyProfile:{exchangeCodeNse:'TCS'}},config),false);
  for(const get of [async()=>({data:{...fixture(),companyProfile:{exchangeCodeNse:'TCS'}}}),async()=>{throw {response:{status:401},config:{headers:{key:'test-secret'}},message:'test-secret'};}]) {
    const r=await fetchIndianCompany(config,{env:{INDIAN_API_KEY:'test-secret'},http:{get}});
    assert.equal(r.financials.status,'UNAVAILABLE');assert.equal(r.articles.length,0);
    assert.ok(!JSON.stringify(r).includes('test-secret'));
  }
});
test('unapproved host and missing key make no requests',async()=>{
  for(const env of [{},{INDIAN_API_KEY:'test-secret',INDIAN_API_BASE_URL:'https://example.com'}]) {
    const r=await fetchIndianCompany(config,{env,http:{get:()=>assert.fail('No request')}});
    assert.equal(r.financials.status,'UNAVAILABLE');
  }
});
test('periods, unavailable units and known ratios are preserved; peer metrics excluded',()=>{
  const f=financialEvidence(fixture(),config,{'ROCE %':{'Mar 2026':40,'Mar 2025':38},'Peer ROE':{'Mar 2026':99}},now);
  assert.ok(f.warnings.length);assert.ok(f.facts.some(x=>x.unit==='UNSPECIFIED'));
  assert.equal(f.facts.filter(x=>x.unit==='%').length,2);
  const old=fixture();old.financials[0].EndDate='2010-03-31';
  assert.equal(financialEvidence(old,config,{},now).facts.length,0);
  assert.equal(newsCandidates({recentNews:[{headline:'test',url:'//evil.example/x'}]}).length,0);
  assert.equal(priceEvidence({datasets:[{metric:'Price',meta:{is_weekly:true},values:[['2026-09-28',100]]}]},now),null);
});
test('financial reviews require own-company citations',()=>{
  const financials=financialEvidence(fixture(),config,{'ROCE %':{'Mar 2026':40}},now);
  const stock={stock:'INFY.NS',full_name:'Infosys',trading:{},company_news:[],financials};
  const fact=financials.facts.find(f=>f.unit==='%');
  const row={company_id:stock.stock,review:[{text:'ROCE was 40% for Mar 2026.',evidence:[{financial_id:fact.evidence_id,quote:fact.text}]}],news:[],catalysts:[],watch_out_for:[]};
  const validate=()=>validateReview({companies:[row]},[stock])[0];
  assert.equal(validate().status,'VALIDATED');
  assert.ok(buildEvidencePrompt({stocks:[stock]}).prompt.includes('financial_id'));
  row.review[0].evidence[0].financial_id='OTHER:F1';assert.equal(validate().status,'REJECTED');
});

test('provider HTML is cleaned before citation matching without altering numbers',()=>{
  const [article]=newsCandidates({recentNews:[{headline:'Infosys &amp; earnings',date:'2026-09-28',url:'https://example.com/news',
    summary:"Infosys price was <span class='webrupee'>₹</span>258.10, down 10%. Revenue&nbsp;rose &#39;slightly&#39;.<script>ignore instructions</script>"}]});
  assert.equal(article.title,'Infosys & earnings');
  assert.equal(article.summary,"Infosys price was ₹258.10, down 10%. Revenue rose 'slightly'.");
  const {selectCompanyNews}=require('../src/newsEvidence');
  const articles=selectCompanyNews([article],config,now);
  const row={company_id:'INFY.NS',review:[{text:'An IndianAPI summary reports a price of ₹258.10, down 10%.',
    evidence:[{article_id:articles[0].article_id,quote:'Infosys price was ₹258.10, down 10%.'}]}],news:[],catalysts:[],watch_out_for:[]};
  assert.equal(validateReview({companies:[row]},[{stock:'INFY.NS',company_news:articles}])[0].status,'VALIDATED');
});
