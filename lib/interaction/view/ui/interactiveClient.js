/**
 * Client-side script for the interactive company-profile page: state, rendering,
 * trend charts and composition tables. Runs in the browser, never on the server.
 * @module lib/interaction/view/ui/interactiveClient
 */
import { STRATEGY_SCRIPT } from './interactiveStrategyClient.js'
import { STOCK_SCREEN_SCRIPT } from './interactiveStockScreenClient.js'
import { COMPANY_SCRIPT } from './interactiveCompanyClient.js'

export const PAGE_SCRIPT = `
const $=s=>document.querySelector(s),$$=s=>[...document.querySelectorAll(s)];
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const S={data:null,rich:null,chart:null,fx:{},trend:{code:null,name:null,series:null,unit:'million'},comp:{code:null,name:null,collapsed:new Set()}};
const BASE=window.__INVEST_API_BASE__||(location.protocol==='file:'?'http://127.0.0.1:3080':location.origin);
// The routes refuse a cross-origin page (a file: document has the opaque "null"
// origin), so the single-file export is a read-only view of its embedded data.
function offline(){return location.protocol==='file:'&&!window.__INVEST_API_BASE__}
function fmt(v,u){if(v==null||v==='')return '—';const n=Number(v);if(!Number.isFinite(n))return '—';return u==='percent'?n.toFixed(2)+'%':n.toLocaleString('en-US',{maximumFractionDigits:1})}
function yoyTag(y){if(y==null)return '<span class="yoy none">同比 —</span>';const n=Number(y),c=n>=0?'up':'down',a=n>=0?'▲':'▼';return '<span class="yoy '+c+'">同比 '+a+' '+Math.abs(n).toFixed(1)+'%</span>'}
/** Quarter number input with −/+ step buttons; supports manual typing. */
function qstep(id,def){return '<span class="qstep" title="季度数"><button class="qbtn" data-step-target="'+id+'" data-step="-1" aria-label="减少季度数">−</button><input class="qnum" id="'+id+'" type="number" min="1" max="64" value="'+def+'" aria-label="季度数"><button class="qbtn" data-step-target="'+id+'" data-step="1" aria-label="增加季度数">+</button></span>'}
// Percentage-point change tag, used by ratio metrics (毛利率 / 营业利润率 / 净利率).
function ppTag(v){if(v==null)return '<span class="yoy none">同比 —</span>';const n=Number(v),c=n>=0?'up':'down',a=n>=0?'▲':'▼';return '<span class="yoy '+c+'">同比 '+a+' '+Math.abs(n).toFixed(2)+'pt</span>'}
function cur(){return '百万'+(S.data?.identity?.currency?' '+S.data.identity.currency:'')}
function defCur(){return String(S.data?.identity?.currency||'').toUpperCase()}
// Money unit label for one series. Returns carry their own reporting currency;
// once converted, the displayed unit is the company default currency.
function moneyUnit(m){
  const c=m&&m.converted?(m.displayCurrency||defCur()):(m&&m.currency?String(m.currency).toUpperCase():'');
  return c?'百万 '+c:'百万';
}
// FX rate cache (per page session): 1 from = X to. Returns null when no rate can
// be fetched, so the caller can leave the original value untouched.
async function fxRate(from,to){
  from=String(from||'').toUpperCase();to=String(to||'').toUpperCase();
  if(!from||!to||from===to)return {rate:1,source:null};
  const key=from+'>'+to;
  if(Object.prototype.hasOwnProperty.call(S.fx,key))return S.fx[key];
  let val=null;
  try{
    const d=await api('/invest/api/fx?from='+encodeURIComponent(from)+'&to='+encodeURIComponent(to));
    if(d&&d.ok&&Number.isFinite(Number(d.rate)))val={rate:Number(d.rate),source:d.source||''};
  }catch(e){val=null}
  S.fx[key]=val;
  return val;
}
// Convert the shareholder-return series to the company's default currency on the
// client. Raw API values are left intact — each point keeps its original number in
// rawValue — so a missing FX rate never corrupts the source data: that point
// simply stays unconverted. Dividends and buy-backs carry their own currency and
// are converted independently.
async function applyReturnFx(){
  const def=defCur();
  if(!def||!N||!N.returns)return;
  for(const m of N.returns){
    const needed=new Set((m.series||[]).filter(p=>p.value!=null&&p.currency).map(p=>String(p.currency).toUpperCase()));
    if(m.currency)needed.add(String(m.currency).toUpperCase());
    const rates={};
    for(const src of needed)if(src!==def)rates[src]=await fxRate(src,def);
    let srcUsed=null,rateUsed=null,fxSource=null;
    for(const pt of (m.series||[])){
      const src=String(pt.currency||m.currency||'').toUpperCase();
      pt.srcCurrency=src||null;pt.converted=false;
      if(pt.value==null||!src||src===def||!rates[src])continue;
      const r=rates[src];
      pt.rawValue=pt.value;pt.value=pt.value*r.rate;pt.converted=true;
      if(!srcUsed){srcUsed=src;rateUsed=r.rate;fxSource=r.source}
    }
    m.converted=!!srcUsed;m.srcCurrency=srcUsed;m.fxRate=rateUsed;m.fxSource=fxSource;m.displayCurrency=def;
  }
}
// 趋势按钮图标：内联 SVG（亮色描边），在透明底按钮上比深色 emoji 更醒目。
const BUILD_ICON='<svg class="btn-icon" viewBox="0 0 24 24" fill="none" stroke="#22d3ee" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><ellipse cx="12" cy="5.5" rx="7.5" ry="3"/><path d="M4.5 5.5v6c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3v-6"/><path d="M4.5 11.5v6c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3v-6"/></svg>'
const TREND_ICON='<svg class="btn-icon" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 17l5.5-6.5 4 3.8L21 5"/><path d="M15.5 5H21v5.5"/></svg>'
// 失败时尽量带上服务端 JSON 里的 error：回测报错（K 线不足、OpenD 未连通）只有原文才说得清。
async function api(u){
  if(offline())throw new Error('离线档案只读，实时接口不可用');
  const r=await fetch(BASE+u);
  const ct=r.headers.get('content-type')||'';
  if(!r.ok){
    let detail='';
    if(ct.includes('application/json')){
      try{const body=await r.json();detail=String(body?.error||body?.message||'')}catch{detail=''}
    }
    throw new Error(detail?detail.split('\\n')[0]:'HTTP '+r.status)
  }
  if(!ct.includes('application/json'))throw new Error('接口未就绪');
  return r.json()
}
function warn(t,show){const b=$('#warningsBox');if(!b)return;b.innerHTML=t;b.classList.toggle('show',!!show)}
// Robust YoY axis: a single extreme quarter (e.g. a low-base recovery) must not
// compress every other reading. Values beyond the 95th percentile magnitude are
// clipped for plotting and listed in the tooltip / markPoint instead.
/** Cap for the YoY axis: 3x the median magnitude, never below 100%. */
function yoyCap(yoys){
  const mags=(yoys||[]).filter(v=>v!=null&&Number.isFinite(Number(v))).map(v=>Math.abs(Number(v))).sort((a,b)=>a-b);
  if(!mags.length)return 100;
  const mid=mags[Math.floor(mags.length/2)];
  const base=mid>0?mid*3:mags[mags.length-1];
  return Math.max(100,Math.round(Math.min(base,mags[mags.length-1]) * 10) / 10);
}
/** Clip one YoY reading to the axis cap (keeps the line readable). */
function cappedYoy(v,cap){
  if(v==null)return null;
  const n=Number(v);
  if(!Number.isFinite(n))return null;
  return Math.max(-cap,Math.min(cap,n));
}
/** YoY axis fixed to [-cap, cap] so outliers cannot rescale the whole chart. */
function yoyAxis(yoys,isPct){
  const cap=yoyCap(yoys);
  const unit=isPct?'pt':'%';
  return {type:'value',name:isPct?'同比(pt)':'同比%',min:-cap,max:cap,axisLabel:{formatter:'{value}'+unit},splitLine:{show:false}};
}
// Period key for chronological ordering (FY last within its year).
function pkey(p){const t=String(p||'');let fy=null,q=null;const m=t.match(/^FY(\\d{4})$/);if(m){fy=+m[1];q=5}else{const n=t.match(/(\\d{4})Q([1-4])/);if(n){fy=+n[1];q=+n[2]}else{const h=t.match(/(\\d{4})H([12])/);if(h){fy=+h[1];q=+h[2]*2}}}return fy==null?-1e12:fy*10+(q??0)}
function ascBy(list){return [...(list||[])].sort((a,b)=>pkey(a.period)-pkey(b.period))}
// 构成 tables read newest -> oldest; trend charts keep ascBy (oldest -> newest).
function descBy(list){return [...(list||[])].sort((a,b)=>pkey(b.period)-pkey(a.period))}
function normSeries(list){return ascBy((list||[]).filter(Boolean).map(s=>({period:s.period,value:s.value,yoy:s.yoy??null,yoyPp:s.yoyPp??null})))}
function normalize(){
  const p=S.data||{},r=S.rich||{};
  const rp=p.revenueProfit||{},cd=p.cashDebt||{},sr=p.shareholderReturns||{};
  const periods=r.periods||rp.trend?.periods||cd.trend?.periods||[];
  let returns=r.returns;
  if(!returns||!returns.length){
    const tr=(sr.trend||[]).filter(x=>x&&x.period);
    returns=[];
    if(tr.some(x=>x.buyback!=null))returns.push({code:'buyback',name:'回购',unit:'million',series:tr.map(x=>({period:x.period,value:x.buyback??null,yoy:x.buybackYoy??null}))});
    if(tr.some(x=>x.dividend!=null))returns.push({code:'dividend',name:'股息',unit:'million',series:tr.map(x=>({period:x.period,value:x.dividend??null,yoy:x.dividendYoy??null}))});
  }
  let cash=r.cashMetrics;
  if(!cash||!cash.length){
    const pickT=code=>{const m=(rp.trend?.metrics||[]).concat(cd.trend?.metrics||[]).find(x=>x.code===code);return m?{unit:m.unit,series:normSeries(m.series)}:null};
    cash=[];
    const ocf=pickT('OPERATING_CF'),icf=pickT('INVESTING_CF'),fin=pickT('FINANCING_CF'),fcf=pickT('FREE_CASH_FLOW'),cap=pickT('CAPEX');
    if(ocf)cash.push({code:'OPERATING_CF',name:'经营净额',unit:'million',series:ocf.series});
    if(icf)cash.push({code:'INVESTING_CF',name:'投资净额',unit:'million',series:icf.series});
    if(fin)cash.push({code:'FINANCING_CF',name:'融资净额',unit:'million',series:fin.series});
    if(fcf)cash.push({code:'FREE_CASH_FLOW',name:'自由现金流',unit:'million',series:fcf.series,note:'派生：经营现金流净额 − 资本开支'});
    if(cap)cash.push({code:'CAPEX',name:'资本开支',unit:'million',series:cap.series});
  }
  return {periods,returns,cash,segments:r.segmentCards||[],segmentMarkdown:r.segmentMarkdown||'',compositions:r.compositions||null,p,cd,sr}
}
let N=null;
function allSeries(){
  if(!N)return [];
  const out=[],seen=new Set();
  // First registration wins: segment cards own the top-level SEG:CODE codes,
  // the composition payload only adds the levels cards do not cover.
  const push=(code,name,unit,series,group,extra)=>{
    if(seen.has(code))return;
    if(series&&series.length&&series.some(x=>x.value!=null)){seen.add(code);out.push({code,name,unit:unit||'million',series,group,...(extra||{})})}
  };
  for(const m of (S.data?.revenueProfit?.trend?.metrics||[]))push(m.code,m.label||m.name,m.unit,ascBy(m.series),'rp');
  for(const m of (S.data?.cashDebt?.trend?.metrics||[]))push(m.code,m.label||m.name,m.unit,ascBy(m.series),'cd');
  for(const m of N.returns)push(m.code,m.name,m.unit,ascBy(m.series),'ret',{currency:m.currency,converted:m.converted,displayCurrency:m.displayCurrency,srcCurrency:m.srcCurrency,fxRate:m.fxRate,fxSource:m.fxSource});
  for(const m of N.cash)push(m.code,m.name,m.unit,ascBy(m.series),'cash');
  for(const c of N.segments)for(const pt of (c.points||[]))push(c.segmentCode+':'+pt.code,c.segmentName+' · '+pt.name,pt.unit,ascBy(pt.series),'seg');
  // Derived segment margins exist only in the composition payload; register them
  // here so the 构成 rows can open a trend chart like any reported metric.
  const sc=S.rich&&S.rich.segmentComposition;
  if(sc&&sc.segments)for(const s of sc.segments)for(const m of (s.metrics||[])){
    if(m.unit!=='percent')continue;
    // Ratio rows carry no amount series: their YoY moves in percentage points.
    const series=(sc.periods||[]).map((p,i)=>({period:p,value:m.values?.[i]??null,yoyPp:m.yoys?.[i]??null}));
    if(series.some(x=>x.value!=null))push(s.code+':'+m.code,s.name+' · '+(sc.metricLabels?.[m.code]||m.code),m.unit,ascBy(series),'seg');
  }
  return out;
}
function seriesBy(code){return allSeries().find(s=>s.code===code)||null}
async function load(rich,build,profileFallback){
  S.rich=rich||null;
  S.data=(rich&&rich.profile)||profileFallback||S.data;
  if(!S.data){warn('无可用数据',true);return}
  // Empty dossier: no local rows yet, but every panel (and its build button) still renders.
  S.empty=!!(rich&&rich.empty);
  const p=S.data,id=p.identity||{};
  const meta=$('#metaLine');meta.style.display='flex';
  meta.innerHTML='<span>公司：<b>'+esc(id.ticker||'')+'</b></span><span>市场：<b>'+esc(id.market||'')+'</b></span><span>金额单位：<b>'+esc(cur())+'</b></span><span>最新期间：<b>'+esc(p.revenueProfit?.latestPeriod||'—')+'</b></span>';
  $('#footnote').style.display='block';
  // Warnings always mirror the CURRENT build: clear the previous batch first.
  const bw=(build&&build.warnings)||[];
  if(bw.length)warn('⚠️ '+bw.map(esc).join('<br>⚠️ '),true);
  else if(S.empty)warn('ℹ️ 本地暂无 ' + esc(id.ticker||'') + ' 的财务报表数据，下面各板块为空。请点击对应板块右上角的「构建档案」/「构建分部」按钮采集；普通查询不会自动采集。',true);
  else warn('',false);
  N=normalize();
  await applyReturnFx();
  render();
}
async function query(){
  const t=$('#tickerInput').value.trim();
  if(!t){$('#topStatus').textContent='请先输入股票代码';return}
  const btn=$('#searchBtn');btn.disabled=true;$('#topStatus').textContent='⏳ 查询中…';
  $('#dashboard').innerHTML='<div class="panel"><div class="panel-body"><div class="empty"><div class="big spin">⏳</div><h4>正在读取 '+esc(t)+' 的档案</h4><div class="hint">优先读取本地 fin.db；库中数据不足时不会自动采集，请在各板块点击「构建」。</div></div></div></div>';
  try{
    const d=await api('/invest/api/profile?ticker='+encodeURIComponent(t)+'&quarters='+$('#rangeQ').value);
    if(!d.ok)throw new Error(d.error||'查询失败');
    await load({profile:d.profile,empty:d.empty===true,...d.rich},d.build);
    $('#topStatus').textContent=d.empty?'✅ 查询完成（本地无数据，请点击板块按钮构建）':'✅ 查询完成';
  }catch(e){
    const emb=(window.__INVEST_RICH__||{})[String(t).toUpperCase()];
    if(emb&&emb.profile){await load(emb,null);warn('⚠️ 实时接口未就绪，已显示内置档案（'+esc(e.message)+'）',true);$('#topStatus').textContent='显示内置档案'}
    else{$('#dashboard').innerHTML='<div class="panel"><div class="panel-body">'+emptyBlock('⚠️','查询失败',esc(e.message))+'</div></div>';$('#topStatus').textContent='❌ 查询失败'}
  }finally{btn.disabled=false}
}
async function sectionBuild(kind,force){
  const t=$('#tickerInput').value.trim();
  if(!t){$('#topStatus').textContent='请先输入股票代码';return}
  const url=kind==='finance'
    ? '/invest/api/income/build?ticker='+encodeURIComponent(t)+'&quarters='+$('#incomeQuarters').value+'&force='+(force?'1':'0')
    : kind==='returns'
      ? '/invest/api/returns/build?ticker='+encodeURIComponent(t)+'&quarters='+$('#retQuarters').value+'&force='+(force?'1':'0')
      : kind==='cashflow'
        ? '/invest/api/key-metrics/build?ticker='+encodeURIComponent(t)+'&quarters='+$('#cashQuarters').value+'&force='+(force?'1':'0')
        : '/invest/api/segments/build?ticker='+encodeURIComponent(t)+'&quarters='+$('#segQuarters').value+'&force='+(force?'1':'0')
  const status=force?'强制构建':'构建';
  const label=kind==='finance'?'档案':kind==='returns'?'股东回报':kind==='cashflow'?'资本开支':'分部';
  $('#topStatus').textContent='⏳ '+status+label+'中…';
  try{
    const d=await api(url);
    if(!d.ok)throw new Error(d.error||status+'失败');
    // A build can legitimately return ok with success:false (e.g. the upstream
    // source is unreachable); refresh the page either way, but report the failure.
    const failed=d.build&&d.build.success===false;
    await query();
    $('#topStatus').textContent=failed
      ?'❌ '+status+label+'失败：'+String(d.build.message||'未知原因')+'（当前展示本地已有数据）'
      :'✅ '+(d.build?.skipped||d.skipped?'本地已有数据，跳过'+status:status+label+'完成');
  }catch(e){$('#topStatus').textContent='❌ '+e.message}
}
function metricCard(m,compCode,compLabel){
  const u=m.unit||'million',nm=m.name||m.label||m.code;
  const arr=ascBy((m.series||[]).filter(x=>x.value!=null));
  const latest=arr[arr.length-1]||{};
  const yoy=latest.yoy!=null?latest.yoy:(arr.length>1&&arr[arr.length-2].value?((latest.value-arr[arr.length-2].value)/Math.abs(arr[arr.length-2].value)*100):null);
  // Margin metrics already are percentages: their YoY is expressed in percentage points.
  const isPct=u==='percent';
  const tag=isPct?ppTag(latest.yoyPp!=null?latest.yoyPp:yoy):yoyTag(yoy);
  const note=m.note?'<em class="tag-derived">'+esc(m.note)+'</em>':'';
  const unitLabel=isPct?'':moneyUnit(m);
  const fxTag=(m.converted&&m.srcCurrency&&m.srcCurrency!==(m.displayCurrency||defCur()))
    ?'<em class="tag-derived" title="原始币种 '+esc(m.srcCurrency)+'，汇率 '+(m.fxRate||'')+(m.fxSource?'（'+esc(m.fxSource)+'）':'')+'">'+esc(m.srcCurrency)+' 换算</em>':'';
  return '<div class="card"><div class="card-title"><span class="name">'+esc(nm)+'</span><span class="code">'+esc(m.code)+'</span></div>'+
    '<div class="card-value">'+fmt(latest.value,u)+'<span class="unit">'+unitLabel+'</span></div>'+
    '<div class="card-sub">'+tag+'<span>'+(latest.period?esc(latest.period):'')+'</span>'+fxTag+'</div>'+
    (note?'<div class="card-sub">'+note+'</div>':'')+
    '<div class="card-actions"><button class="btn primary" data-trend="'+esc(m.code)+'" data-name="'+esc(nm)+'">'+TREND_ICON+'趋势图</button>'+
    '<button class="btn" data-comp="'+esc(compCode||m.code)+'" data-name="'+esc(nm)+'">'+(compLabel||'🧩 构成')+'</button></div></div>';
}
/** A metric is only displayable when at least one period carries a value. */
function hasValue(m){
  return !!(m&&(m.series||[]).some(x=>x.value!=null));
}
/** Cards for one cash-flow panel, in the requested order. */
function cashCards(cash,codes){
  return codes.map(c=>cash.find(m=>m.code===c)).filter(hasValue).map(m=>metricCard(m)).join('');
}
/**
 * 自由现金流 panel: FCF and capex only (quarterly basis). The two operating
 * activities live in the 现金流 panel below.
 */
function freeCashFlowRows(cash){
  return '<div class="cards">'+cashCards(cash,['FREE_CASH_FLOW','CAPEX'])+'</div>';
}
/**
 * 现金流 panel: the three activities (经营 / 投资 / 融资) in one row of three
 * cards. Card styling is the default grid — only the column count differs from
 * the 资产表 panel, so both panels render identical metric cards.
 */
function cashFlowRows(cash){
  const known=new Set(['OPERATING_CF','INVESTING_CF','FINANCING_CF','FREE_CASH_FLOW','CAPEX']);
  const rest=cash.filter(m=>!known.has(m.code)).filter(hasValue).map(m=>metricCard(m)).join('');
  return '<div class="cards cols-3">'+cashCards(cash,['OPERATING_CF','INVESTING_CF','FINANCING_CF'])+rest+'</div>';
}
/**
 * 资产表 panel: two cards — 资产 (TOTAL_ASSETS) and 负债 (TOTAL_LIABILITIES).
 * Both carry a 「构成」 button that opens the WHOLE balance sheet
 * (资产 / 负债 / 所有者权益) from compositions.balance, so either card is an
 * entry point to the same table.
 */
function balanceCards(){
  const findNode=(nodes,code)=>{
    for(const n of nodes||[]){
      if(n.code===code)return n;
      const hit=findNode(n.children,code);
      if(hit)return hit;
    }
    return null;
  };
  const periods=(S.rich&&S.rich.compositionPeriods)||[];
  // Series first; the composition tree is the fallback for payloads that carry
  // the balance table but no standalone series (e.g. an older rich profile).
  const seriesOf=code=>{
    const s=seriesBy(code);
    if(s&&(s.series||[]).some(x=>x.value!=null))return s.series;
    const tree=(S.rich&&S.rich.compositions&&S.rich.compositions.balance)||[];
    const node=findNode(tree,code);
    if(!node||!periods.length)return null;
    return periods.map((p,i)=>{
      const c=(node.cells||[])[i]||{};
      return {period:p,value:c.value??null,yoy:c.yoy??null,yoyPp:c.yoyPp??null};
    });
  };
  const cards=[['TOTAL_ASSETS','资产'],['TOTAL_LIABILITIES','负债']]
    .map(([code,name])=>{
      const series=seriesOf(code);
      if(!series)return '';
      return metricCard({code,name,unit:'million',series},'section:balance');
    })
    .filter(Boolean)
    .join('');
  return cards;
}
/** Section shell: title / subtitle / composition link / right-aligned controls. */
function panel(title,sub,compCode,controls,body){
  const comp=compCode?'<button class="link-btn" data-comp="'+esc(compCode)+'" data-name="'+esc(title)+'">🧩 板块构成</button>':'';
  return '<div class="panel"><div class="panel-head"><h3>'+esc(title)+'<span class="panel-sub">'+esc(sub||'')+'</span></h3>'+comp+
    '<span class="spacer"></span>'+(controls?'<span class="panel-ctrl">'+controls+'</span>':'')+'</div>'+
    '<div class="panel-body">'+(body||'')+'</div></div>';
}
/** Empty state: icon + headline + guidance. */
function emptyBlock(icon,title,hint){
  return '<div class="empty"><div class="big">'+icon+'</div><h4>'+esc(title)+'</h4><div class="hint">'+(hint||'')+'</div></div>';
}
function render(){
  const p=S.data||{},r=N||{},rp=p.revenueProfit||{};
  const ticker=esc(p.identity?.ticker||'');
  let h='';
  const rpMetrics=['REVENUE','OPERATING_INCOME','NET_INCOME','GROSS_MARGIN','OPERATING_MARGIN','NET_MARGIN']
    .map(code=>allSeries().find(s=>s.code===code)).filter(Boolean);
  // 半年报发行人的列是 H1 + FY，控件说明随之改成「期间数」，含义仍是一个输入框对应 N 个列。
  const finCtl=(rp.basis&&rp.basis!=='最近季度'?'期间数':'季度数')+qstep('incomeQuarters',4)+
    '<button class="btn primary" id="incomeBuildBtn">'+BUILD_ICON+' 构建档案</button>'+
    '<button class="btn" id="incomeForceBtn">♻️ 强制构建</button>';
  h+=panel('收入和利润',esc(rp.latestPeriod||'')+' · '+esc(rp.basis||'最近季度')+' · 构成仅含利润表指标','section:income',finCtl,
    rpMetrics.length?'<div class="cards">'+rpMetrics.map(m=>metricCard(m)).join('')+'</div>':emptyBlock('📄','暂无财务数据','点击右上角「构建档案」采集三大表与关键字数据。'));
  // 业务分部：构建按钮始终展示，无论当前是否有分部数据。
  const segCtl='季度数'+qstep('segQuarters',4)+
    '<button class="btn primary" id="segBuildBtn">♻️ 构建分部</button>'+
    '<button class="btn" id="segForceBtn">♻️ 强制构建</button>';
  let segBody='';
  if(r.segments&&r.segments.length){
    segBody='<div class="cards">';
    for(const c of r.segments){
      let rows='';
      for(const pt of (c.points||[])){
        rows+='<div class="item-row"><span class="i-name">'+esc(pt.name)+'</span><span class="i-val">'+fmt(pt.value,'million')+'<span class="unit">百万</span></span>'+yoyTag(pt.yoy)+
          '<span class="i-actions"><button class="link-btn" data-trend="'+esc(c.segmentCode+':'+pt.code)+'" data-name="'+esc(c.segmentName+' · '+pt.name)+'">趋势</button>'+
          '<button class="link-btn" data-comp="'+esc(c.segmentCode+':'+pt.code)+'" data-name="'+esc(c.segmentName+' · '+pt.name)+'">构成</button></span></div>';
      }
      segBody+='<div class="card"><div class="card-title"><span class="name">'+esc(c.segmentName)+'</span><span class="code">'+(c.period?'分部 · '+esc(c.period):'分部')+'</span></div><div class="item-rows">'+rows+'</div></div>';
    }
    segBody+='</div>';
  }else{
    segBody=emptyBlock('🧩','暂无分部数据','点击右上角「♻️ 构建分部」从本地财报提取分部并写入 fin.db；需要 <code>financial_reports/'+ticker+'</code> 下存在含表格的 HTML / PDF / TXT 财报。');
  }
  h+=panel('业务分部','顶级分部最近季度 · 构成查看分部层级数据','section:segment',segCtl,segBody);
  // 股东回报：构建按钮始终展示，无论当前是否有数据（数据源为东财，可通过配置改用富途企业行动）。
  const retCtl='季度数'+qstep('retQuarters',4)+
    '<button class="btn primary" id="retBuildBtn">'+BUILD_ICON+' 构建数据</button>'+
    '<button class="btn" id="retForceBtn">♻️ 强制构建</button>';
  const retBody=(r.returns&&r.returns.length)?'<div class="cards">'+r.returns.map(m=>metricCard(m)).join('')+'</div>'
    :emptyBlock('💸','暂无股东回报数据','数据由关键指标提取从财报文本中抽取（股息 DIVIDENDS_PAID / 回购 SHARE_BUYBACK），按季度展示；点击右上角「构建数据」提取，无本地财报文件时会先自动下载。');
  // A metric counts as present only when it carries at least one value in the
  // current period window; all-empty metrics must not render (or keep their
  // panel alive), otherwise LI-class profiles show rows of "—" placeholders.
  const hasCash=code=>(r.cash||[]).some(m=>m.code===code&&(m.series||[]).some(x=>x.value!=null));
  // 第一行：股东回报 | 自由现金流（自由现金流 + 资本开支，季度口径，带构建控件）。
  // 自由现金流：构建按钮始终展示，构建的是资本开支（ICS_CAPEX）关键指标。
  const cashCtl='季度数'+qstep('cashQuarters',4)+
    '<button class="btn primary" id="cashBuildBtn">'+BUILD_ICON+' 构建数据</button>'+
    '<button class="btn" id="cashForceBtn">♻️ 强制构建</button>';
  const fcfBody=(hasCash('FREE_CASH_FLOW')||hasCash('CAPEX'))?freeCashFlowRows(r.cash)
    :emptyBlock('💰','暂无现金流数据','自由现金流与资本开支取现金流量表与资产负债表（点击「收入和利润」的「构建档案」采集）；资本开支优先取财报文本提取的 ICS_CAPEX，缺失时回落到报表中的 CAPEX。');
  h+='<div class="panel-row">';
  h+=panel('股东回报','最近季度 · 回购 / 股息 · 构成为季度回购与股息','section:returns',retCtl,retBody);
  h+=panel('自由现金流',(rp.latestPeriod||'')+' · 自由现金流 / 资本开支 · 构成取现金流量表','section:cashflow',cashCtl,fcfBody);
  h+='</div>';
  // 第二行：资产表 | 现金流（经营 / 投资 / 融资三活动，只读，不带构建控件）。
  const balCards=balanceCards();
  // 资产表 2 个指标 → cols-2，现金流 3 个指标 → cols-3；两者卡片样式完全一致，
  // 面板宽度按指标数 2:3 分配（.panel-row.panels-2-3），单张卡片因此等宽。
  const balBody=balCards?'<div class="cards cols-2">'+balCards+'</div>'
    :emptyBlock('🏛️','暂无资产负债表数据','资产 / 负债取资产负债表（TOTAL_ASSETS / TOTAL_LIABILITIES）；点击「收入和利润」的「构建档案」采集三大表后即可查看。');
  const flowBody=(hasCash('OPERATING_CF')||hasCash('INVESTING_CF'))?cashFlowRows(r.cash)
    :emptyBlock('🏦','暂无现金流数据','经营 / 投资 / 融资活动净额取现金流量表（点击「收入和利润」的「构建档案」采集）；构成含三大活动净额及资本开支。');
  h+='<div class="panel-row panels-2-3">';
  h+=panel('资产表','最近期间 · 资产 / 负债 · 点击「构成」查看整张资产负债表','section:balance',null,balBody);
  h+=panel('现金流','经营 / 投资 / 融资活动净额 · 构成取现金流量表','section:cashflow',null,flowBody);
  h+='</div>';
  $('#dashboard').innerHTML=h;
}

/**
 * Explain that the chart library is unavailable, naming the mirrors that were
 * tried so a blocked network is distinguishable from a broken page.
 */
function showEchartsMissing(){
  $('#trendChart').style.display='none';
  const msg=$('#trendMsg');
  msg.classList.add('show');
  msg.textContent='图表库 ECharts 未能加载（已尝试国内与海外镜像）。请检查网络或代理后刷新；表格与数值不受影响。'
}
function openTrend(code,name){
  const s=seriesBy(code);
  if(!s||!s.series||!s.series.some(x=>x.value!=null)){warn('该指标暂无趋势数据',true);return}
  S.trend={code,name,series:s.series,unit:s.unit||'million',currency:s.currency,converted:s.converted,displayCurrency:s.displayCurrency,srcCurrency:s.srcCurrency};
  $('#trendTitle').textContent=name+'（'+code+'）· 趋势';
  $('#trendModal').classList.toggle('above',$('#compModal').classList.contains('show'));
  $('#trendModal').classList.add('show');
  drawTrend();
}
function drawTrend(){
  const s=S.trend;if(!s)return;
  let pts=ascBy((s.series||[]).filter(x=>x.value!=null));
  const q=Number($('#trendQuarters')?.value);
  if(Number.isFinite(q)&&q>0)pts=pts.slice(-Math.floor(q));
  if(!pts.length){$('#trendChart').style.display='none';$('#trendMsg').classList.add('show');$('#trendMsg').textContent='暂无数据';return}
  // ECharts loads asynchronously from a mirror chain; a click that arrives while
  // it is still loading must wait for the promise instead of reporting failure.
  if(typeof echarts==='undefined'&&window.__ECHARTS_READY__&&window.__ECHARTS_STATUS__==='loading'){
    $('#trendChart').style.display='none';$('#trendMsg').classList.add('show');$('#trendMsg').textContent='正在加载图表库…';
    window.__ECHARTS_READY__.then(ok=>{if(ok&&S.trend&&S.trend.code===s.code)drawTrend();else if(!ok)showEchartsMissing()});
    return
  }
  const isPct=s.unit==='percent',vu=isPct?'%':moneyUnit(s);
  const periods=pts.map(x=>x.period),vals=pts.map(x=>Number(x.value));
  // Ratio metrics move in percentage points, so their change line uses yoyPp.
  const yoys=pts.map(x=>{const v=isPct?(x.yoyPp!=null?x.yoyPp:x.yoy):x.yoy;return v==null?null:Number(v)});
  const qPts=pts.filter(p=>/^\\d{4}Q[1-4]$/.test(p.period));
  const qAvail=qPts.length>=4;
  $('#trendViewCtrl').style.display=qAvail?'':'none';
  if(!qAvail)$('#trendView').value='line';
  $('#trendChart').style.display='block';$('#trendMsg').classList.remove('show');
  if(typeof echarts==='undefined'){showEchartsMissing();return}
  if(!S.chart)S.chart=echarts.init($('#trendChart'));
  const axisStyle={axisLine:{lineStyle:{color:'#d7deea'}},axisLabel:{color:'#7c8798',fontSize:11},nameTextStyle:{color:'#7c8798',fontSize:11},splitLine:{lineStyle:{color:'#f1f4f9'}}};
  const tip={trigger:'axis',backgroundColor:'rgba(15,23,42,.92)',borderWidth:0,padding:[9,12],textStyle:{color:'#f8fafc',fontSize:12},axisPointer:{type:'line',lineStyle:{color:'#94a3b8',type:'dashed'}}};
  if($('#trendView').value==='quarter'&&qAvail){
    const cols={1:'#2563eb',2:'#18a058',3:'#f59e0b',4:'#e04536'};
    const years=[...new Set(qPts.map(p=>p.period.slice(0,4)))].sort();
    const lk={};qPts.forEach(p=>lk[p.period]=p);
    S.chart.setOption({
      title:{text:'分季度视图 · 同季度跨年对比',textStyle:{fontSize:12,fontWeight:'normal',color:'#7c8798'},left:'center',top:22},
      tooltip:tip,
      legend:{data:['Q1','Q2','Q3','Q4'],top:0,icon:'roundRect',itemWidth:10,itemHeight:10,textStyle:{color:'#475569',fontSize:12}},
      grid:{left:64,right:28,top:58,bottom:44},
      xAxis:{type:'category',data:years,name:'年份',...axisStyle,axisTick:{show:false}},
      yAxis:{type:'value',name:vu,scale:true,...axisStyle},
      series:[1,2,3,4].map(q=>({name:'Q'+q,type:'line',connectNulls:true,symbol:'circle',symbolSize:7,emphasis:{focus:'series',scale:1.4},
        lineStyle:{width:2.5,color:cols[q]},itemStyle:{color:cols[q],borderColor:'#fff',borderWidth:1.5},
        data:years.map(y=>{const pp=lk[y+'Q'+q];return pp?Number(pp.value):null})}))
    },true);
  }else{
    const cap=yoyCap(yoys);
    const clip=yoys.map(v=>cappedYoy(v,cap));
    S.chart.setOption({
      tooltip:Object.assign({},tip,{formatter:ps=>{
        if(!ps||!ps.length)return '';
        const i=ps[0].dataIndex,pt=pts[i]||{};
        const yv=yoys[i];
        return '<div style="font-weight:600;margin-bottom:4px">'+esc(pt.period||'')+'</div>'+
          '<div>'+esc(s.name||'')+'：<b>'+fmt(pt.value,s.unit)+'</b>'+(isPct?'':' '+moneyUnit(s))+(pt.converted&&pt.srcCurrency?'（原 '+esc(pt.srcCurrency)+' '+fmt(pt.rawValue,s.unit)+'）':'')+'</div>'+
          '<div style="color:#fbbf24">同比 '+(yv==null?'—':(yv>=0?'+':'')+Number(yv).toFixed(2)+(isPct?'pt':'%'))+(yv!=null&&Math.abs(yv)>cap?'（超出坐标，已裁剪）':'')+'</div>';
      }}),
      legend:{data:['数值('+vu+')',isPct?'同比(pt)':'同比(%)'],top:0,icon:'roundRect',itemWidth:10,itemHeight:10,textStyle:{color:'#475569',fontSize:12}},
      grid:{left:64,right:64,top:46,bottom:52},
      xAxis:{type:'category',data:periods,axisLabel:{rotate:45,color:'#7c8798',fontSize:11},axisLine:axisStyle.axisLine,axisTick:{show:false},splitLine:{show:false}},
      yAxis:[{type:'value',name:vu,scale:true,...axisStyle},{type:'value',name:isPct?'同比(pt)':'同比%',min:-cap,max:cap,axisLabel:{formatter:'{value}'+(isPct?'pt':'%'),color:'#7c8798',fontSize:11},axisLine:{lineStyle:{color:'#d7deea'}},splitLine:{show:false},nameTextStyle:{color:'#7c8798',fontSize:11}}],
      series:[
        {name:'数值('+vu+')',type:'line',smooth:true,symbol:'circle',symbolSize:7,data:vals,
         lineStyle:{width:2.8,color:'#2563eb'},itemStyle:{color:'#2563eb',borderColor:'#fff',borderWidth:1.5},
         areaStyle:{color:new echarts.graphic.LinearGradient(0,0,0,1,[{offset:0,color:'rgba(37,99,235,.22)'},{offset:1,color:'rgba(37,99,235,0)'}])}},
        // Outliers stay visible as points but are clipped out of the axis range, so a
        // single 2000%+ quarter cannot flatten every other reading.
        {name:isPct?'同比(pt)':'同比(%)',type:'line',yAxisIndex:1,data:clip,symbol:'circle',symbolSize:5,connectNulls:true,
         lineStyle:{width:2,type:'dashed',color:'#f59e0b'},itemStyle:{color:'#f59e0b'},
         markPoint:{symbol:'pin',symbolSize:38,itemStyle:{color:'#f97316'},label:{formatter:'异常',color:'#fff',fontSize:10},
           data:yoys.map((v,i)=>({value:Number(v),coord:[periods[i],clip[i]],name:periods[i]})).filter(x=>Number.isFinite(x.value)&&Math.abs(x.value)>cap)}}
      ]
    },true);
  }
  S.chart.resize();
}

function compBase(code){
  if(code==='buyback'||code==='dividend')return 'returns';
  if(code==='section:returns')return 'returns';
  if(code==='section:balance')return 'balance';
  if(code==='section:segment')return 'segment';
  if(code==='section:income')return 'income';
  if(code==='section:cashflow')return 'cashflow';
  if(String(code).includes(':'))return 'segment';
  const cashCodes=['OPERATING_CF','FREE_CASH_FLOW','CAPEX','INVESTING_CF','FINANCING_CF'];
  if(cashCodes.includes(code))return 'cashflow';
  if(code==='REVENUE'||code==='OPERATING_INCOME'||code==='NET_INCOME'||/MARGIN/.test(code))return 'income';
  // Remaining balance-sheet items belong to the 自由现金流 composition.
  return 'cashflow';
}
function synthesizedTree(code,periods){
  const all=allSeries(),rows=[];
  const target=all.find(s=>s.code===code);
  if(target)rows.push({code,name:target.name,unit:target.unit,derived:false,cells:periods.map(p=>{const x=(target.series||[]).find(v=>v.period===p);return {value:x?x.value:null,ratio:null}}),children:[]});
  const base=((all.find(s=>s.code==='REVENUE')||{}).series)||[];
  const baseVal=p=>{const x=base.find(v=>v.period===p);return x&&x.value?Number(x.value):null};
  for(const s of all){
    if(s.code===code)continue;
    if(!periods.some(p=>(s.series||[]).some(v=>v.period===p&&v.value!=null)))continue;
    rows.push({code,name:s.name,unit:s.unit,derived:false,cells:periods.map(p=>{const x=(s.series||[]).find(v=>v.period===p);const val=x?x.value:null;const b=baseVal(p);
      return {value:val,ratio:(val!=null&&b)?Math.round(Number(val)/b*1000)/10:null}}),children:[]});
  }
  return rows;
}
  // 股东回报 构成：only quarterly buyback / dividend rows (no statement items).
function returnsTree(){
  const series=N.returns||[];
  let periods=descBy((series[0]?.series)||[]).map(x=>x.period);
  const q=Number($('#compQuarters')?.value);
  if(Number.isFinite(q)&&q>0)periods=periods.slice(0,Math.floor(q));
  const tree=series.map(s=>({code:s.code,name:s.name,unit:s.unit||'million',derived:false,trendCode:s.code,
    currency:s.currency,converted:s.converted,displayCurrency:s.displayCurrency,srcCurrency:s.srcCurrency,
    cells:periods.map(p=>{const x=(s.series||[]).find(v=>v.period===p);return {value:x?x.value:null,rawValue:x?x.rawValue:null,converted:!!(x&&x.converted),srcCurrency:x?x.srcCurrency:null,ratio:null}}),children:[]}));
  const converted=series.filter(s=>s.converted&&s.srcCurrency&&s.srcCurrency!==defCur());
  const basis=converted.length
    ? '季度回购 / 股息金额 · 原 '+converted.map(s=>esc(s.srcCurrency)+'→'+esc(s.displayCurrency||defCur())).join('、')+' 按汇率换算'
    : '季度回购 / 股息金额';
  return {tree,periods,basis,group:'returns'};
}
// 业务分部 构成：multi-layer segment tree (L1 -> L2 -> L3).
// Every segment is one group row (▼/▶ collapses its sub-tree); its own metric
// rows sit indented below it, then the child segment groups, recursively.
// The dropdown narrows the metric set — the segment hierarchy never changes.
const REPORTED_SEG_CODES=['REVENUE','COST_OF_REVENUE','GROSS_PROFIT','OPERATING_INCOME','ADJUSTED_EBITA'];
function segmentTree(){
  const sc=S.rich&&S.rich.segmentComposition;
  if(!sc||!sc.segments||!sc.segments.length)return {tree:[],periods:[],basis:'分部层级',group:'segment'};
  // sc.periods already arrives newest -> oldest from the server.
  let periods=(sc.periods||[]).slice();
  const q=Number($('#compQuarters')?.value);
  if(Number.isFinite(q)&&q>0)periods=periods.slice(0,Math.floor(q));
  const metrics=(sc.metrics||[]).filter(Boolean);
  const wanted=S.comp.metric;
  const single=(wanted&&metrics.includes(wanted))?wanted:null;
  const shown=single?[single]:metrics;
  const byParent=new Map();
  for(const s of sc.segments){const k=s.parent||'__root__';if(!byParent.has(k))byParent.set(k,[]);byParent.get(k).push(s)}
  const metricAt=(s,code)=>(s.metrics||[]).find(x=>x.code===code)||null;
  const valueAt=(s,code,p)=>{const m=metricAt(s,code);if(!m)return null;const i=(sc.periods||[]).indexOf(p);return i<0?null:(m.values[i]??null)};
  // Derived margins travel with their own YoY series (pp), amounts with a relative one.
  const yoyAt=(s,code,p)=>{const m=metricAt(s,code);if(!m)return null;const i=(sc.periods||[]).indexOf(p);return i<0?null:(m.yoys?.[i]??null)};
  const unitAt=(s,code)=>metricAt(s,code)?.unit||'million';
  const hasAny=(s,code)=>(s.metrics||[]).some(m=>m.code===code&&m.values.some(v=>v!=null));
  // Metric rows of one segment, in the configured metric order.
  const rowsOf=s=>shown.filter(code=>hasAny(s,code)).map(code=>{
    const unit=unitAt(s,code),isPct=unit==='percent';
    return {
      code:s.code+'::'+code,
      name:sc.metricLabels?.[code]||code,
      unit,
      derived:!!metricAt(s,code)&&!REPORTED_SEG_CODES.includes(code),
      trendCode:s.code+':'+code,
      cells:periods.map(p=>{
        const y=yoyAt(s,code,p);
        return {value:valueAt(s,code,p),ratio:null,yoy:isPct?null:y,yoyPp:isPct?y:null};
      }),
      children:[],
    };
  });
  // 其他 / Others 是兜底分部，固定排在同级最后，不跟随代码顺序。
  const isOther=s=>/^(其他|其它|others?|其他業務|其他业务|其他服務及銷售)/i.test(String(s.name||'').trim());
  // 同级分部按收入由高到低排列：取该分部最近一期有值的收入，收入缺失的排在有值之后。
  const revenueOf=s=>{
    for(const p of (sc.periods||[])){
      const v=valueAt(s,'REVENUE',p);
      if(v!=null&&Number.isFinite(Number(v)))return Number(v);
    }
    return null;
  };
  const byRevenue=(a,b)=>{
    const other=(isOther(a)?1:0)-(isOther(b)?1:0);
    if(other)return other;
    const ra=revenueOf(a),rb=revenueOf(b);
    if(ra==null&&rb==null)return 0;
    if(ra==null)return 1;
    if(rb==null)return -1;
    return rb-ra;
  };
  const build=parent=>(byParent.get(parent)||[])
    .slice()
    .sort(byRevenue)
    .map(s=>{
      const children=build(s.code)
      return {code:s.code,name:s.name,kind:'group',segment:true,level:Number(s.level||1),rows:rowsOf(s),children}
    }).filter(g=>g.rows.length||g.children.length);
  const label=single?(sc.metricLabels?.[single]||single):null;
  return {
    tree:build('__root__'),periods,
    basis:label?'分部层级 · 仅看 '+label+'；点击分部名折叠下级':'缩进行为该分部指标',
    group:'segment',metrics,metricLabels:sc.metricLabels||{},activeMetric:single||'',flat:false,
  };
}
// Income-statement reading order: each margin follows the amount it is derived
// from (毛利率 after 毛利, 营业利润率 after 营业利润, 净利率 after 净利润).
const MARGIN_AFTER={GROSS_MARGIN:'GROSS_PROFIT',OPERATING_MARGIN:'OPERATING_INCOME',NET_MARGIN:'NET_INCOME'};
function reorderedTree(group,nodes){
  if(group!=='income'||!Array.isArray(nodes))return nodes;
  const marginKeys=new Set(Object.keys(MARGIN_AFTER));
  const rows=nodes.filter(n=>!marginKeys.has(n.code));
  const out=[];
  for(const n of rows){
    out.push(n);
    for(const [margin,anchor] of Object.entries(MARGIN_AFTER)){
      if(anchor!==n.code)continue;
      const m=nodes.find(x=>x.code===margin);
      if(m)out.push(m);
    }
  }
  // Keep any margin whose anchor is absent so nothing silently disappears.
  for(const [margin] of Object.entries(MARGIN_AFTER)){
    const m=nodes.find(x=>x.code===margin);
    if(m&&!out.includes(m))out.push(m);
  }
  return out;
}
const CASH_CARD_CODES=['OPERATING_CF','INVESTING_CF','FINANCING_CF','FREE_CASH_FLOW','CAPEX'];
// Row 1 of the 自由现金流 panel (三大活动净额) reads the ANNUAL cash-flow statement;
// row 2 (自由现金流 / 资本开支) stays quarterly.
const CASH_ANNUAL_CODES=['OPERATING_CF','INVESTING_CF','FINANCING_CF'];
function isCashAnnual(code){return CASH_ANNUAL_CODES.includes(code)}
function compRoot(){
  const code=S.comp.code,group=compBase(code);
  if(group==='returns')return returnsTree();
  if(group==='segment')return segmentTree();
  const annual=group==='cashflow'&&isCashAnnual(code);
  // The server already returns composition periods newest -> oldest; the
  // fallback tree is built over the same list so both agree.
  // An annual drill-down falls back to the quarterly list when the payload has
  // no FY columns, so older payloads still render instead of going blank.
  const annualSrc=(S.rich&&S.rich.annualCompositionPeriods)||[];
  // 收入和利润 有自己的期间轴（半年报发行人：H1 + FY 交替），列头必须跟着它的
  // 构成树走，否则表头与单元格会错位。
  const incomeSrc=(S.rich&&S.rich.incomeCompositionPeriods)||[];
  const srcPeriods=annual&&annualSrc.length?annualSrc
    :group==='income'&&incomeSrc.length?incomeSrc
    :(S.rich&&S.rich.compositionPeriods)||descBy(((N&&N.periods)||[]).map(p=>({period:p}))).map(x=>x.period);
  let periodsDesc=(srcPeriods||[]).filter(Boolean);
  const q=Number($('#compQuarters')?.value);
  // The quarter input drives both rows: an annual row shows one column per year.
  if(Number.isFinite(q)&&q>0)periodsDesc=periodsDesc.slice(0,Math.max(1,Math.floor(annual?Math.ceil(q/4):q)));
  // Prefer the annual tree for the annual row, but fall back to the quarterly
  // composition payload when the server has not shipped FY columns yet.
  const richTree=S.rich&&S.rich.compositions
    ?S.rich.compositions[annual?'cashflowAnnual':group]||S.rich.compositions[group]
    :null;
  // A section-level drill-down has no series of its own: fall back to the
  // section's anchor metric so the synthesized tree still has a usable base.
  const fallbackCode=group==='balance'?'TOTAL_ASSETS':code;
  const full=(richTree&&richTree.length)?richTree:reorderedTree(group,synthesizedTree(fallbackCode,periodsDesc));
  // 现金流面板的每张卡片都有自己的构成口径：三大活动看自己的子树，
  // FCF 看「FCF = 经营现金流净额 − 资本开支」这条派生关系。
  const focused=group==='cashflow'?cashFocusedTree(code,full,periodsDesc):null;
  const tree=focused||full;
  const basis=group==='balance'?'整张资产负债表（资产 / 负债 / 所有者权益）'
    :group!=='cashflow'?'占营业收入比'
    :(code==='FREE_CASH_FLOW'||code==='CAPEX')?'自由现金流 = 经营现金流净额 − 资本开支；'
    :'经营活动 / 投资活动 / 融资活动 / 资本开支';
  // focus marks the cash-flow drill-down, where the tree already starts at the
  // clicked metric: the standalone target row would only duplicate it.
  return {tree,periods:periodsDesc,basis,group,focus:!!focused,annual};
}
/**
 * Cash-flow 构成 focus. Each card drills into its own row's indicators:
 * row 1 (经营/投资/融资) shows the three activity trees side by side,
 * row 2 (自由现金流/资本开支) shows FCF = 经营现金流净额 − 资本开支.
 */
function cashFocusedTree(code,tree,periods){
  const find=(nodes,c)=>{
    for(const n of nodes||[]){
      if(n.code===c)return n;
      const hit=find(n.children,c);
      if(hit)return hit;
    }
    return null;
  };
  // Annual drill-downs (row 1) are keyed to FY columns, so the tree cell is the
  // only correct source; the quarterly series is the fallback for row 2.
  const cellsOf=c=>{
    const node=find(tree,c);
    if(node&&Array.isArray(node.cells)&&node.cells.length===periods.length
      &&node.cells.some(x=>x.value!=null)){
      return periods.map((p,i)=>({value:node.cells[i].value??null,ratio:null}));
    }
    const s=seriesBy(c),ser=(s&&s.series)||[];
    return periods.map(p=>{const x=ser.find(v=>v.period===p);return {value:x?x.value:null,ratio:null}});
  };
  const leaf=c=>{
    const s=seriesBy(c);
    if(!s)return null;
    return {code:c,name:s.name,unit:s.unit||'million',derived:c==='FREE_CASH_FLOW',cells:cellsOf(c),children:[]};
  };
  // Only the cash-flow cards focus; the panel-level button keeps the whole tree.
  if(!CASH_CARD_CODES.includes(code))return null;
  const hasCells=node=>{
    if((node.cells||[]).some(c=>c.value!=null))return true;
    return (node.children||[]).some(hasCells);
  };
  // Keep children that actually carry a value; fall back to a bare leaf row.
  const subtree=c=>{
    const node=find(tree,c);
    if(node&&hasCells(node))return node;
    return leaf(c);
  };
  if(code==='FREE_CASH_FLOW'||code==='CAPEX'){
    const fcf=leaf('FREE_CASH_FLOW'),ocf=subtree('OPERATING_CF'),capex=leaf('CAPEX');
    if(!fcf)return null;
    fcf.children=[ocf,capex].filter(Boolean);
    return [fcf];
  }
  const roots=['OPERATING_CF','INVESTING_CF','FINANCING_CF'].map(subtree).filter(Boolean);
  return roots.length?roots:null;
}
function openComp(code,name){
  S.comp={code,name,collapsed:new Set(),metric:null};
  $('#compModal').classList.add('show');
  $('#compTitle').textContent=name+'（'+code+'）· 构成';
  drawComp();
}
/** 自由现金流板块的构成不展示灰色占比（c-ratio），其余板块保持原样。 */
function compShowRatio(){
  return !(S.comp&&compBase(S.comp.code)==='cashflow');
}
/** One metric row: name cell (indented) + one cell per period. */
function compMetricRow(n,pad,toggle){
  const tc=n.trendCode||n.code;
  const showRatio=compShowRatio();
  let html='<tr><td class="name-cell" style="padding-left:'+pad+'px">'+
    (toggle?'<span class="toggle" data-toggle="'+esc(n.code)+'">'+toggle+'</span>'
      :'<span class="toggle" style="cursor:default">·</span>')+
    '<span class="metric-link" data-ctrend="'+esc(tc)+'" data-cname="'+esc(n.name)+'">'+esc(n.name)+'</span>'+
    (n.derived?'<em class="tag-derived">派生</em>':'')+
    (n.converted&&n.srcCurrency?'<em class="tag-derived" title="原币种 '+esc(n.srcCurrency)+'">'+esc(n.srcCurrency)+'→'+esc(n.displayCurrency||defCur())+'</em>':'')+'</td>';
  for(const c of (n.cells||[])){
    // Composition cells carry YoY: percentage points for margins, percent for amounts.
    const delta=c.yoyPp!=null?Number(c.yoyPp).toFixed(2)+'pt':c.yoy!=null?Number(c.yoy).toFixed(1)+'%':null;
    const dy=c.yoyPp!=null?c.yoyPp:c.yoy;
    html+='<td><div class="c-val">'+fmt(c.value,n.unit)+'</div>'+
      (c.converted&&c.srcCurrency?'<div class="c-ratio">原 '+esc(c.srcCurrency)+' '+fmt(c.rawValue,n.unit)+'</div>':'')+
      (showRatio&&c.ratio!=null?'<div class="c-ratio">'+Number(c.ratio).toFixed(1)+'%</div>':'')+
      (delta!=null?'<div class="c-yoy '+(Number(dy)>=0?'up':'down')+'">'+delta+'</div>':'')+'</td>';
  }
  return html+'</tr>';
}

/**
 * One collapsible group row (a 分部 or a cash-flow subtree heading), styled like
 * the segment table: ▼/▶ toggle plus a bold name, values kept on the children.
 */
function compGroupRow(g,pad,colCount,tag,cells,trend){
  const kids=(g.children||[]).length>0||(g.rows||[]).length>0;
  const coll=S.comp.collapsed.has(g.code);
  const showRatio=compShowRatio();
  let html='<tr class="seg-group"><td class="name-cell" style="padding-left:'+pad+'px">'+
    (kids?'<span class="toggle" data-toggle="'+esc(g.code)+'">'+(coll?'▶':'▼')+'</span>':'<span class="toggle" style="cursor:default">·</span>')+
    '<span class="seg-group-name" data-toggle="'+esc(g.code)+'" title="点击折叠/展开「'+esc(g.name)+'」">'+esc(g.name)+'</span>'+
    (tag?'<em class="tag-derived">'+esc(tag)+'</em>':g.derived?'<em class="tag-derived">派生</em>':'')+
    (trend?'<span class="group-trend" data-ctrend="'+esc(trend.code)+'" data-cname="'+esc(trend.name)+'" title="查看趋势">趋势</span>':'')+
    '</td>';
  if(cells&&cells.length){
    // A cash-flow subtree heading keeps its own values in the group row, so
    // folding the children never hides the headline numbers.
    for(const c of cells){
      const delta=c.yoyPp!=null?Number(c.yoyPp).toFixed(2)+'pt':c.yoy!=null?Number(c.yoy).toFixed(1)+'%':null;
      const dy=c.yoyPp!=null?c.yoyPp:c.yoy;
      html+='<td><div class="c-val">'+fmt(c.value,g.unit)+'</div>'+
        (showRatio&&c.ratio!=null?'<div class="c-ratio">'+Number(c.ratio).toFixed(1)+'%</div>':'')+
        (delta!=null?'<div class="c-yoy '+(Number(dy)>=0?'up':'down')+'">'+delta+'</div>':'')+'</td>';
    }
  }else{
    html+='<td class="seg-group-cell" colspan="'+(colCount||1)+'"></td>';
  }
  return html+'</tr>';
}
/**
 * One segment group row plus, when expanded, the segment's own metric rows and
 * its child segments (recursively). Mirrors the multi-layer 分部 layout: a
 * segment name owns everything indented beneath it.
 */
function compSegmentRows(gs,depth,colCount,pad){
  const groupPad=pad+(depth-1)*18,metricPad=groupPad+18;
  let html='';
  for(const g of gs||[]){
    html+=compGroupRow(g,groupPad,colCount,'分部');
    if(S.comp.collapsed.has(g.code))continue;
    for(const r of (g.rows||[]))html+=compMetricRow(r,metricPad);
    html+=compSegmentRows(g.children,depth+1,colCount,pad);
  }
  return html;
}
function drawComp(){
  const treeEl=$('#compTree'),msg=$('#compMsg');
  const s=seriesBy(S.comp.code);
  const root=compRoot(),tree=root.tree;
  const periods=(root.periods||[]).slice();
  if(!periods.length){treeEl.innerHTML='';msg.classList.add('show');msg.textContent='暂无构成数据';return}
  let html='';
  if(root.group==='cashflow'&&root.focus){
    html+='<div class="comp-toolbar"><span class="lbl hint">子指标按层级展开；点击指标名或 ▼ 可折叠 / 展开下级明细。</span></div>';
  }
  if(root.group==='segment'&&root.metrics&&root.metrics.length>0){
    html+='<div class="comp-toolbar"><span class="lbl">查看指标</span><select id="compMetric">'+
      '<option value=""'+(root.activeMetric?'':' selected')+'>全部指标</option>'+
      root.metrics.map(mc=>'<option value="'+esc(mc)+'"'+(mc===root.activeMetric?' selected':'')+'>仅看 '+esc(root.metricLabels?.[mc]||mc)+'</option>').join('')+
      '</select><span class="lbl hint">分部按层级展开，每个分部下列出其指标；点击分部名可折叠下级。</span></div>';
  }
  const nameCol=root.group==='segment'?'业务分部 · 指标（分层）':root.group==='returns'?'指标（季度）':'指标（分层）';
  html+='<table class="comp-table"><thead><tr><th class="name-col">'+nameCol+'</th>'+periods.map(p=>'<th>'+esc(p)+'</th>').join('')+'</tr></thead><tbody>';
  if(!root.focus&&root.group!=='returns'&&root.group!=='segment'&&s&&s.series&&s.series.length){
    const ser=ascBy(s.series);
    html+='<tr class="target"><td class="name-cell">'+esc(s.name)+'</td>'+periods.map(p=>{
      const x=ser.find(v=>v.period===p);
      const yy=x&&x.yoyPp!=null?'<div class="c-yoy '+(x.yoyPp>=0?'up':'down')+'">'+Number(x.yoyPp).toFixed(2)+'pt</div>':x&&x.yoy!=null?'<div class="c-yoy '+(x.yoy>=0?'up':'down')+'">'+Number(x.yoy).toFixed(1)+'%</div>':'';
      return '<td><div class="c-val">'+fmt(x&&x.value,s.unit)+'</div>'+yy+'</td>';
    }).join('')+'</tr>';
  }
  if(root.group==='segment'){
    html+=compSegmentRows(tree,1,periods.length,12);
  }else{
    const walk=(nodes,level)=>{
      for(const n of nodes||[]){
        const kids=(n.children||[]).length>0,coll=S.comp.collapsed.has(n.code);
        // Cash-flow subtrees already start at the clicked metric: render that
        // top level as a group heading so its sub-indicators fold like 分部.
        const asGroup=root.group==='cashflow'&&level===1;
        if(asGroup){html+=compGroupRow(n,12,periods.length,null,n.cells,{code:n.trendCode||n.code,name:n.name})}
        else html+=compMetricRow({...n,trendCode:n.trendCode||n.code},12+((n.indent!=null?n.indent:level-1)*18),kids?(coll?'▶':'▼'):null);
        if(kids&&!coll)walk(n.children,level+1);
      }
    };
    walk(tree,1);
  }
  html+='</tbody></table>';
  treeEl.innerHTML=html;
  const sel=$('#compMetric');
  if(sel)sel.addEventListener('change',()=>{S.comp.metric=sel.value;drawComp()});
  const unitNote=root.group==='returns'&&(root.tree||[]).some(n=>n.converted)
    ?'金额单位 '+cur()+'（'+root.basis.replace('季度回购 / 股息金额 · ','')+'）'
    :'金额单位 '+cur();
  $('#compBasis').textContent=unitNote+'；'+root.basis+'；点指标名看趋势';
  msg.classList.remove('show');
}

function toggleComp(code){if(S.comp.collapsed.has(code))S.comp.collapsed.delete(code);else S.comp.collapsed.add(code);drawComp()}$$('.close-btn').forEach(b=>b.addEventListener('click',()=>{const el=$('#'+b.dataset.close);if(el)el.classList.remove('show')}));
$('#searchBtn').addEventListener('click',query);
$('#tickerInput').addEventListener('keydown',e=>{if(e.key==='Enter')query()});
$('#trendView').addEventListener('change',drawTrend);
// Modal 季度数 drives a fresh query: the window is decided server-side, so a
// larger value needs more periods back. Only the modal redraws — the dashboard
// behind it keeps its own 季度数 and is never re-rendered here.
let rangeSeq=0;
async function reloadRange(quarters){
  const t=$('#tickerInput').value.trim();
  if(!t)return false;
  const seq=++rangeSeq;
  try{
    const d=await api('/invest/api/profile?ticker='+encodeURIComponent(t)+'&quarters='+quarters);
    if(seq!==rangeSeq)return false; // a newer window already won
    if(!d.ok)throw new Error(d.error||'查询失败');
    S.rich={profile:d.profile,empty:d.empty===true,...d.rich};
    S.data=d.profile||S.data;
    S.empty=!!(d.rich&&d.rich.empty)||d.empty===true;
    N=normalize();
    await applyReturnFx();
    return true;
  }catch(e){
    if(seq===rangeSeq)warn('⚠️ 季度数刷新失败：'+esc(e.message),true);
    return false;
  }
}
// Debounced so typing "16" does not fire a request for "1" first.
function syncQuarter(id,requery){
  const el=$('#'+id);
  if(!el||!requery)return;
  let timer=null;
  const fire=()=>{
    const n=Number(el.value);
    if(!Number.isFinite(n)||n<1)return;
    clearTimeout(timer);
    timer=setTimeout(async()=>{
      const q=Math.floor(n);
      await requery(q);
      drawTick();
    },380);
  };
  el.addEventListener('input',fire);
  el.addEventListener('change',fire);
}
// Fetch the window, then let the modal redraw from the refreshed data.
syncQuarter('trendQuarters',async q=>{
  if(!$('#trendModal').classList.contains('show'))return;
  if(!await reloadRange(q))return;
  const s=seriesBy(S.trend.code);
  if(s&&s.series){S.trend.series=s.series;S.trend.unit=s.unit||S.trend.unit;S.trend.currency=s.currency;S.trend.converted=s.converted;S.trend.displayCurrency=s.displayCurrency;S.trend.srcCurrency=s.srcCurrency}
});
syncQuarter('compQuarters',async q=>{
  if(!$('#compModal').classList.contains('show'))return;
  await reloadRange(q);
});
function drawTick(){
  if($('#trendModal').classList.contains('show'))drawTrend();
  if($('#compModal').classList.contains('show'))drawComp();
}
// Delegate clicks on the −/+ buttons next to every quarter input.
document.addEventListener('click',e=>{
  const b=e.target.closest('.qbtn[data-step-target]');if(!b)return;
  const el=document.getElementById(b.dataset.stepTarget);if(!el)return;
  const step=Number(b.dataset.step)||0;
  const cur=Number(el.value);const base=Number.isFinite(cur)?cur:Number(el.getAttribute('value'))||1;
  const next=Math.max(Number(el.min)||1,Math.min(Number(el.max)||64,base+step));
  el.value=String(next);
  el.dispatchEvent(new Event('input',{bubbles:true}));
});
// 板块级构建：普通构建先查数据，存在则跳过；强制构建直接更新。
$('#dashboard').addEventListener('click',e=>{
  const inc=e.target.closest('#incomeBuildBtn'),incF=e.target.closest('#incomeForceBtn');
  const seg=e.target.closest('#segBuildBtn'),segF=e.target.closest('#segForceBtn');
  const ret=e.target.closest('#retBuildBtn'),retF=e.target.closest('#retForceBtn');
  const cash=e.target.closest('#cashBuildBtn'),cashF=e.target.closest('#cashForceBtn');
  if(inc){sectionBuild('finance',false);return}
  if(incF){sectionBuild('finance',true);return}
  if(seg){sectionBuild('segments',false);return}
  if(segF){sectionBuild('segments',true);return}
  if(ret){sectionBuild('returns',false);return}
  if(retF){sectionBuild('returns',true);return}
  if(cash){sectionBuild('cashflow',false);return}
  if(cashF){sectionBuild('cashflow',true);return}
});
$('#dashboard').addEventListener('click',e=>{
  const t=e.target.closest('[data-trend]'),c=e.target.closest('[data-comp]');
  if(t)openTrend(t.dataset.trend,t.dataset.name);
  else if(c)openComp(c.dataset.comp,c.dataset.name);
});
$('#compTree').addEventListener('click',e=>{
  const tg=e.target.closest('[data-toggle]'),tr=e.target.closest('[data-ctrend]');
  if(tg){toggleComp(tg.dataset.toggle);return}
  if(tr){$('#compModal').classList.remove('show');openTrend(tr.dataset.ctrend,tr.dataset.cname)}
});
window.addEventListener('load',()=>{
  const r=window.__INVEST_RICH__,p=window.__INVEST_PROFILE__;
  const hint=offline()?'✅ 离线档案：只显示内置数据，实时查询需通过 http://127.0.0.1:18888/invest/ui 打开':'✅ 已加载内置档案；点击「查询」可实时刷新';
  if(r&&r.profile){$('#tickerInput').value=(r.profile.identity&&r.profile.identity.ticker)||'';load(r,null).then(()=>warn(hint,true))}
  else if(p&&p.identity){$('#tickerInput').value=p.identity.ticker||'';load(null,null,p).then(()=>warn(hint,true))}
});
// 交易策略 tab 的脚本（独立模块，依赖本作用域内的 api / esc / $ / fmt / emptyBlock）。
${STRATEGY_SCRIPT}
// 条件选股 tab 的脚本（同上，共享作用域）。
${STOCK_SCREEN_SCRIPT}
// 公司列表 tab 的脚本（同上，共享作用域）。
${COMPANY_SCRIPT}
`
