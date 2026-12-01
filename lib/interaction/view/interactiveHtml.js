/**
 * Interactive company-profile page (design: view layer).
 * Pure HTML template with embedded client script; no data access.
 * @module lib/interaction/view/interactiveHtml
 */

/** The single-page interactive dossier (five sections, trend/composition). */
export const UI_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>iAgent 财务分析 · 公司档案</title>
<script src="https://cdn.jsdelivr.net/npm/echarts@5.5.1/dist/echarts.min.js"><\/script>
<style>
:root{--up:#e04536;--down:#18a058;--muted:#7c8798;--text:#141b26;--border:#e6eaf2;--accent:#2563eb;--bg:#eef1f7;--radius:14px;--shadow:0 1px 2px rgba(16,24,40,.04),0 8px 24px -14px rgba(16,24,40,.22)}
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei","Segoe UI",sans-serif;background:var(--bg);color:var(--text);font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased}
header{position:sticky;top:0;z-index:50;background:linear-gradient(135deg,#101a2e 0%,#1e3a8a 46%,#2563eb 100%);color:#fff;padding:16px 28px;display:flex;align-items:center;gap:22px;flex-wrap:wrap;box-shadow:0 8px 28px -18px rgba(15,23,42,.9)}
header h1{font-size:18px;font-weight:650;letter-spacing:.2px;white-space:nowrap;display:flex;align-items:baseline;gap:8px}
header h1 small{font-weight:400;opacity:.72;font-size:12px}
.search{display:flex;gap:10px;flex:1;min-width:280px;max-width:720px;flex-wrap:wrap;align-items:center}
.search input{flex:1;min-width:180px;padding:10px 14px;border-radius:10px;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.14);color:#fff;font-size:14px;outline:none;transition:.15s}
.search input::placeholder{color:rgba(255,255,255,.62)}
.search input:focus{background:rgba(255,255,255,.22);border-color:rgba(255,255,255,.5)}
.search select{padding:10px 12px;border-radius:10px;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.14);color:#fff;font-size:14px;cursor:pointer;outline:none}
.search select option{color:#141b26}
.search button{padding:10px 20px;border-radius:10px;border:none;font-size:14px;font-weight:600;cursor:pointer;background:#fbbf24;color:#1f2733;transition:.15s;box-shadow:0 4px 14px -8px rgba(251,191,36,.95)}
.search button:hover{background:#fcd34d}
.search button:disabled{opacity:.6;cursor:not-allowed}
.search .field{display:inline-flex;align-items:center;gap:6px;font-size:13px;color:rgba(255,255,255,.82);white-space:nowrap}
#topStatus{color:#fef3c7;font-size:12px;white-space:nowrap}
.page{max-width:1320px;margin:0 auto;padding:20px 28px 44px}
.meta-line{color:var(--muted);display:none;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:14px;font-size:12.5px}
.meta-line span{background:#fff;border:1px solid var(--border);border-radius:999px;padding:4px 12px}
.meta-line b{color:var(--text);font-weight:600}
.warnings{margin-bottom:14px;padding:11px 14px;background:#fffbeb;border:1px solid #fde68a;border-radius:10px;color:#92400e;display:none;font-size:13px;line-height:1.7}
.warnings.show{display:block}
.panel{background:#fff;border:1px solid var(--border);border-radius:var(--radius);box-shadow:var(--shadow);margin-bottom:16px;overflow:hidden}
.panel-head{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:13px 18px;border-bottom:1px solid var(--border);background:linear-gradient(180deg,#fbfcff,#f6f9fe)}
.panel-head h3{font-size:15px;font-weight:650;display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
.panel-sub{font-size:12px;font-weight:400;color:var(--muted)}
.panel-head .spacer{flex:1}
.panel-body{padding:16px 18px}
.panel-body>.empty{padding:40px 16px}
.empty .big.spin{animation:pulse 1.2s ease-in-out infinite}
@keyframes pulse{0%,100%{opacity:.45;transform:scale(.94)}50%{opacity:1;transform:scale(1)}}
.panel-body.flush{padding:0}
.panel-ctrl{display:inline-flex;gap:6px;align-items:center;font-size:12px;color:var(--muted);flex-wrap:wrap}
.panel-ctrl select,.panel-ctrl input{padding:6px 9px;border:1px solid var(--border);border-radius:8px;font-size:12.5px;outline:none;background:#fff;color:var(--text);transition:.15s}
.panel-ctrl select:focus,.panel-ctrl input:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(37,99,235,.12)}
/* Quarter stepper: number input plus up/down buttons (native spinners hidden). */
.qstep{display:inline-flex;align-items:center;gap:0;border:1px solid var(--border);border-radius:8px;background:#fff;overflow:hidden;vertical-align:middle}
.qstep input.qnum{width:52px;padding:6px 4px;text-align:center;border:none;border-radius:0;font-size:12.5px;outline:none;background:#fff;color:var(--text);-moz-appearance:textfield}
.qstep input.qnum::-webkit-inner-spin-button,.qstep input.qnum::-webkit-outer-spin-button{-webkit-appearance:none;margin:0}
.qstep input.qnum:focus{box-shadow:inset 0 0 0 1px var(--accent)}
.qstep button.qbtn{width:24px;height:30px;border:none;background:#f6f9fe;color:var(--accent);font-size:13px;line-height:1;cursor:pointer;padding:0;transition:.15s}
.qstep button.qbtn:hover{background:#e4edff}
.qstep button.qbtn:active{background:#cbd9ff}
.qstep button.qbtn:disabled{opacity:.45;cursor:not-allowed}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(248px,1fr));gap:14px}
.cash-rows{display:flex;flex-direction:column;gap:14px}
.cash-rows .cards{position:relative}
.cash-basis{font-size:11px;color:var(--muted);font-weight:600;letter-spacing:.02em}
.cash-basis.annual{color:#2563eb}
.card{background:#fff;border:1px solid var(--border);border-radius:12px;padding:16px;display:flex;flex-direction:column;gap:10px;transition:.16s}
.card:hover{border-color:#c7d2fe;box-shadow:0 10px 26px -20px rgba(37,99,235,.75)}
.card-title{display:flex;align-items:center;justify-content:space-between;gap:8px}
.card-title .name{font-size:14px;font-weight:600}
.card-title .code{font-size:10.5px;color:var(--muted);background:#f1f4f9;border-radius:6px;padding:2px 7px;white-space:nowrap}
.card-value{font-size:27px;font-weight:700;letter-spacing:-.6px;font-variant-numeric:tabular-nums}
.card-value .unit{font-size:12px;font-weight:400;color:var(--muted);margin-left:6px}
.card-sub{display:flex;align-items:center;gap:10px;color:var(--muted);font-size:12.5px}
.yoy{font-size:12px;font-weight:600;padding:2px 8px;border-radius:999px;white-space:nowrap}
.yoy.up{color:var(--up);background:rgba(224,69,54,.10)}
.yoy.down{color:var(--down);background:rgba(24,160,88,.10)}
.yoy.none{color:var(--muted);background:#f1f4f9}
.card-actions{display:flex;gap:8px;margin-top:auto;padding-top:8px;flex-wrap:wrap}
.btn{padding:6px 13px;border-radius:8px;border:1px solid var(--border);background:#fff;cursor:pointer;font-size:12.5px;color:var(--text);transition:.15s}
.btn:hover{border-color:var(--accent);color:var(--accent)}
.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}
.btn.primary:hover{background:#1d4ed8}
.btn:disabled{opacity:.55;cursor:not-allowed}
.item-rows{display:flex;flex-direction:column;gap:8px}
.item-row{display:flex;align-items:center;gap:8px;padding:8px 10px;background:#f8fafc;border-radius:9px;font-size:12.5px;flex-wrap:wrap}
.item-row .i-name{color:var(--muted);width:82px;flex-shrink:0}
.item-row .i-val{font-weight:600;min-width:92px;font-variant-numeric:tabular-nums}
.item-row .i-actions{margin-left:auto;display:flex;gap:8px}
.link-btn{background:none;border:none;color:var(--accent);cursor:pointer;font-size:12px;padding:0;transition:.15s}
.link-btn:hover{text-decoration:underline}
.empty{padding:56px 24px;text-align:center;color:var(--muted);line-height:1.9}
.empty .big{font-size:38px;line-height:1;margin-bottom:12px;opacity:.9}
.empty h4{font-size:15px;color:var(--text);font-weight:600;margin-bottom:6px}
.empty .hint{font-size:12.5px;max-width:560px;margin:0 auto}
.footnote{padding:6px 2px 0;color:var(--muted);font-size:11.5px;line-height:1.8}
.modal-mask{display:none;position:fixed;inset:0;background:rgba(15,23,42,.5);backdrop-filter:blur(2px);z-index:100;justify-content:center;align-items:flex-start;padding:40px 16px;overflow-y:auto}
.modal-mask.show{display:flex}
.modal-mask.above{z-index:200}
.modal{background:#fff;border-radius:16px;width:100%;max-width:1080px;padding:20px 22px;box-shadow:0 24px 60px -18px rgba(2,6,23,.5)}
.modal-head{display:flex;align-items:center;gap:12px;margin-bottom:14px;flex-wrap:wrap}
.modal-head h2{font-size:16px;font-weight:650}
.modal-head .ctrl{display:flex;align-items:center;gap:6px;font-size:12.5px;color:var(--muted)}
.modal-head select,.modal-head input{padding:5px 9px;border:1px solid var(--border);border-radius:8px;font-size:12.5px;outline:none;background:#fff;color:var(--text)}
.modal-head .spacer{flex:1}
.close-btn{border:none;background:#f1f4f9;width:30px;height:30px;border-radius:50%;cursor:pointer;font-size:14px;color:var(--muted);transition:.15s}
.close-btn:hover{background:#e5e8ef;color:var(--text)}
#trendChart{width:100%;height:420px}
.modal-msg{padding:44px;text-align:center;color:var(--muted);display:none}
.modal-msg.show{display:block}
.comp-wrap{border:1px solid var(--border);border-radius:12px;max-height:68vh;overflow:auto}
.comp-table{width:100%;border-collapse:collapse;font-size:12.5px}
.comp-table th,.comp-table td{border-bottom:1px solid #f1f4f9;padding:8px 12px;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.comp-table thead th{background:#f8fafc;position:sticky;top:0;z-index:2;font-weight:600}
.comp-table .name-cell{text-align:left;position:sticky;left:0;background:#fff;z-index:1;box-shadow:2px 0 8px -6px rgba(0,0,0,.2);min-width:210px}
.comp-table thead .name-col{text-align:left;position:sticky;left:0;z-index:3;background:#f8fafc;min-width:210px}
.comp-table tbody tr:hover td{background:#f8fafc}
.comp-table tbody tr.target td{background:#eff6ff;font-weight:600}
/* 分部构成：下级分部为整行分组（▼/▶ 折叠），指标行缩进在下级分部之下。 */
.comp-table tbody tr.seg-group td{background:#eef2ff}
.comp-table tbody tr.seg-group:hover td{background:#e6ecff}
.comp-table tbody tr.seg-group .name-cell{background:#eef2ff}
.comp-table .seg-group-cell{padding:0}
.seg-group-name{font-weight:600;color:#4338ca;cursor:pointer}
.seg-group-name:hover{text-decoration:underline}
.c-val{font-weight:600}
.c-ratio{font-size:10.5px;color:var(--muted);font-weight:400;margin-top:1px}
.c-yoy{font-size:10.5px;font-weight:500;margin-top:1px}
.c-yoy.up{color:var(--up)}
.c-yoy.down{color:var(--down)}
.basis-hint{font-size:11.5px;color:var(--muted)}
.toggle{display:inline-block;width:14px;color:var(--muted);cursor:pointer;user-select:none}
.metric-link{cursor:pointer}
.metric-link:hover{color:var(--accent);text-decoration:underline}
.comp-toolbar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:0 0 12px;font-size:12.5px;color:var(--muted)}
.comp-toolbar .lbl{white-space:nowrap}
.comp-toolbar .hint{font-size:11.5px;opacity:.85}
.comp-toolbar select{padding:6px 9px;border:1px solid var(--border);border-radius:8px;font-size:12.5px;background:#fff;color:var(--text);outline:none}
.comp-toolbar select:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(37,99,235,.12)}
.tag-derived{font-style:normal;font-size:10px;color:#92400e;background:#fef3c7;border-radius:5px;padding:1px 5px;margin-left:6px}
.build-tip{font-size:12.5px;color:var(--muted);line-height:1.8;background:#f8fafc;border:1px solid var(--border);border-radius:10px;padding:12px 14px}
@media(max-width:860px){
header{padding:13px 14px;gap:10px}
header h1{font-size:16px}
header h1 small{display:none}
.page{padding:14px 12px 32px}
.panel-head{padding:12px 14px}
.panel-body{padding:14px}
.cards{grid-template-columns:1fr}
#trendChart{height:320px}
.modal{padding:16px}
.comp-table .name-cell,.comp-table thead .name-col{min-width:150px}
}
@media(max-width:540px){
.search{min-width:0;gap:8px}
.search input{min-width:110px;flex:1 1 100%}
.search select{flex:1 1 auto}
.search button{flex:1 1 100%}
.panel-ctrl{width:100%}
.card-value{font-size:24px}
.modal-mask{padding:12px 8px}
}</style></head><body>
<header><h1>📊 iAgent 财务分析<small>核心指标 · 趋势 · 构成</small></h1><div class="search">
<input id="tickerInput" placeholder="输入股票代码，如 00700 / BABA / 600519" value="00700">
<span class="field">季度数<span class="qstep" title="季度数"><button class="qbtn" data-step-target="rangeQ" data-step="-1" aria-label="减少季度数">−</button><input class="qnum" id="rangeQ" type="number" min="1" max="64" value="16" aria-label="季度数"><button class="qbtn" data-step-target="rangeQ" data-step="1" aria-label="增加季度数">+</button></span></span>
<button id="searchBtn">查询</button><span id="topStatus"></span></div></header>
<div class="page"><div class="meta-line" id="metaLine"></div><div class="warnings" id="warningsBox"></div>
<div id="dashboard"><div class="panel"><div class="panel-body"><div class="empty"><div class="big">📈</div><h4>尚未载入公司档案</h4><div class="hint">输入股票代码后点击「查询」读取本地 fin.db；数据不全时，在对应板块点击「构建」按需采集。核心指标展示最近季度数值与同比，「趋势」查看折线图，「构成」查看历年表格。</div></div></div></div></div>
<div class="footnote" id="footnote" style="display:none">说明：金额单位为百万原币种；红涨绿跌；趋势弹窗支持「连续趋势 / 同季度跨年对比」；构成表小字为占比与同比。数据以本地 fin.db 为准。</div></div>
<div class="modal-mask" id="trendModal"><div class="modal"><div class="modal-head"><h2 id="trendTitle">趋势</h2><span class="ctrl" id="trendViewCtrl">视图<select id="trendView"><option value="line">连续趋势</option><option value="quarter">同季度对比</option></select></span><span class="spacer"></span><span class="ctrl">季度数<span class="qstep" title="季度数"><button class="qbtn" data-step-target="trendQuarters" data-step="-1" aria-label="减少季度数">−</button><input class="qnum" id="trendQuarters" type="number" min="1" max="64" value="16" aria-label="趋势季度数"><button class="qbtn" data-step-target="trendQuarters" data-step="1" aria-label="增加季度数">+</button></span></span><button class="close-btn" data-close="trendModal">✕</button></div><div id="trendChart"></div><div class="modal-msg" id="trendMsg"></div></div></div>
<div class="modal-mask" id="compModal"><div class="modal"><div class="modal-head"><h2 id="compTitle">构成</h2><span class="basis-hint" id="compBasis"></span><span class="spacer"></span><span class="ctrl">季度数<span class="qstep" title="季度数"><button class="qbtn" data-step-target="compQuarters" data-step="-1" aria-label="减少季度数">−</button><input class="qnum" id="compQuarters" type="number" min="1" max="64" value="16" aria-label="构成季度数"><button class="qbtn" data-step-target="compQuarters" data-step="1" aria-label="增加季度数">+</button></span></span><button class="close-btn" data-close="compModal">✕</button></div><div class="comp-wrap" id="compTree"></div><div class="modal-msg" id="compMsg"></div></div></div>
<script>
const $=s=>document.querySelector(s),$$=s=>[...document.querySelectorAll(s)];
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const S={data:null,rich:null,chart:null,trend:{code:null,name:null,series:null,unit:'million'},comp:{code:null,name:null,collapsed:new Set()}};
const BASE=window.__INVEST_API_BASE__||(location.protocol==='file:'?'http://127.0.0.1:3080':location.origin);
function fmt(v,u){if(v==null||v==='')return '—';const n=Number(v);if(!Number.isFinite(n))return '—';return u==='percent'?n.toFixed(2)+'%':n.toLocaleString('en-US',{maximumFractionDigits:1})}
function yoyTag(y){if(y==null)return '<span class="yoy none">同比 —</span>';const n=Number(y),c=n>=0?'up':'down',a=n>=0?'▲':'▼';return '<span class="yoy '+c+'">同比 '+a+' '+Math.abs(n).toFixed(1)+'%</span>'}
/** Quarter number input with −/+ step buttons; supports manual typing. */
function qstep(id,def){return '<span class="qstep" title="季度数"><button class="qbtn" data-step-target="'+id+'" data-step="-1" aria-label="减少季度数">−</button><input class="qnum" id="'+id+'" type="number" min="1" max="64" value="'+def+'" aria-label="季度数"><button class="qbtn" data-step-target="'+id+'" data-step="1" aria-label="增加季度数">+</button></span>'}
// Percentage-point change tag, used by ratio metrics (毛利率 / 营业利润率 / 净利率).
function ppTag(v){if(v==null)return '<span class="yoy none">同比 —</span>';const n=Number(v),c=n>=0?'up':'down',a=n>=0?'▲':'▼';return '<span class="yoy '+c+'">同比 '+a+' '+Math.abs(n).toFixed(2)+'pt</span>'}
function cur(){return '百万'+(S.data?.identity?.currency?' '+S.data.identity.currency:'')}
async function api(u){const r=await fetch(BASE+u);if(!r.ok)throw new Error('HTTP '+r.status);const ct=r.headers.get('content-type')||'';if(!ct.includes('application/json'))throw new Error('接口未就绪');return r.json()}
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
    if(ocf)cash.push({code:'OPERATING_CF',name:'经营现金流净额',unit:'million',series:ocf.series});
    if(icf)cash.push({code:'INVESTING_CF',name:'投资现金流净额',unit:'million',series:icf.series});
    if(fin)cash.push({code:'FINANCING_CF',name:'融资现金流净额',unit:'million',series:fin.series});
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
  const push=(code,name,unit,series,group)=>{
    if(seen.has(code))return;
    if(series&&series.length&&series.some(x=>x.value!=null)){seen.add(code);out.push({code,name,unit:unit||'million',series,group})}
  };
  for(const m of (S.data?.revenueProfit?.trend?.metrics||[]))push(m.code,m.label||m.name,m.unit,ascBy(m.series),'rp');
  for(const m of (S.data?.cashDebt?.trend?.metrics||[]))push(m.code,m.label||m.name,m.unit,ascBy(m.series),'cd');
  for(const m of N.returns)push(m.code,m.name,m.unit,ascBy(m.series),'ret');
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
  meta.innerHTML='<span>公司：<b>'+esc(id.ticker||'')+'</b></span><span>市场：<b>'+esc(id.market||'')+'</b></span><span>金额单位：<b>'+esc(cur())+'</b></span><span>最新季度：<b>'+esc(p.revenueProfit?.latestPeriod||'—')+'</b></span>';
  $('#footnote').style.display='block';
  // Warnings always mirror the CURRENT build: clear the previous batch first.
  const bw=(build&&build.warnings)||[];
  if(bw.length)warn('⚠️ '+bw.map(esc).join('<br>⚠️ '),true);
  else if(S.empty)warn('ℹ️ 本地暂无 ' + esc(id.ticker||'') + ' 的财务报表数据，下面各板块为空。请点击对应板块右上角的「🏗️ 构建档案」/「♻️ 构建分部」按钮采集；普通查询不会自动采集。',true);
  else warn('',false);
  N=normalize();render();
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
function metricCard(m){
  const u=m.unit||'million',nm=m.name||m.label||m.code;
  const arr=ascBy((m.series||[]).filter(x=>x.value!=null));
  const latest=arr[arr.length-1]||{};
  const yoy=latest.yoy!=null?latest.yoy:(arr.length>1&&arr[arr.length-2].value?((latest.value-arr[arr.length-2].value)/Math.abs(arr[arr.length-2].value)*100):null);
  // Margin metrics already are percentages: their YoY is expressed in percentage points.
  const isPct=u==='percent';
  const tag=isPct?ppTag(latest.yoyPp!=null?latest.yoyPp:yoy):yoyTag(yoy);
  const note=m.note?'<em class="tag-derived">'+esc(m.note)+'</em>':'';
  return '<div class="card"><div class="card-title"><span class="name">'+esc(nm)+'</span><span class="code">'+esc(m.code)+'</span></div>'+
    '<div class="card-value">'+fmt(latest.value,u)+'<span class="unit">'+(isPct?'':'百万')+'</span></div>'+
    '<div class="card-sub">'+tag+'<span>'+(latest.period?esc(latest.period):'')+'</span></div>'+
    (note?'<div class="card-sub">'+note+'</div>':'')+
    '<div class="card-actions"><button class="btn primary" data-trend="'+esc(m.code)+'" data-name="'+esc(nm)+'">📈 趋势图</button>'+
    '<button class="btn" data-comp="'+esc(m.code)+'" data-name="'+esc(nm)+'">🧩 构成</button></div></div>';
}
/**
 * 自由现金流 panel: two rows — row 1 the three activity totals (ANNUAL cash-flow
 * statement), row 2 FCF and capex (quarterly).
 */
function cashRows(cash){
  const row1=['OPERATING_CF','INVESTING_CF','FINANCING_CF'],row2=['FREE_CASH_FLOW','CAPEX'];
  const pickRow=codes=>codes.map(c=>cash.find(m=>m.code===c)).filter(Boolean).map(metricCard).join('');
  let h='<div class="cash-rows">';
  const r1=pickRow(row1);
  if(r1)h+='<div class="cash-row" data-basis="annual"><div class="cash-basis annual">年度（FY）现金流报表 · 经营 / 投资 / 融资</div><div class="cards">'+r1+'</div></div>';
  const r2=pickRow(row2);
  if(r2)h+='<div class="cash-row" data-basis="quarter"><div class="cash-basis">季度口径 · 自由现金流 / 资本开支</div><div class="cards">'+r2+'</div></div>';
  // Anything the server sends that the two rows do not cover must still render.
  const known=new Set(row1.concat(row2)),rest=cash.filter(m=>!known.has(m.code));
  if(rest.length)h+='<div class="cards">'+rest.map(metricCard).join('')+'</div>';
  return h+'</div>';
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
  const finCtl='季度数'+qstep('incomeQuarters',4)+
    '<button class="btn primary" id="incomeBuildBtn">🏗️ 构建档案</button>'+
    '<button class="btn" id="incomeForceBtn">♻️ 强制构建</button>';
  h+=panel('收入和利润',esc(rp.latestPeriod||'')+' · 最近季度 · 构成仅含利润表指标','section:income',finCtl,
    rpMetrics.length?'<div class="cards">'+rpMetrics.map(metricCard).join('')+'</div>':emptyBlock('📄','暂无财务数据','点击右上角「🏗️ 构建档案」采集三大表与关键字数据。'));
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
  // 股东回报：构建按钮始终展示，无论当前是否有数据（数据源为富途企业行动接口）。
  const retCtl='季度数'+qstep('retQuarters',4)+
    '<button class="btn primary" id="retBuildBtn">🏗️ 构建数据</button>'+
    '<button class="btn" id="retForceBtn">♻️ 强制构建</button>';
  const retBody=(r.returns&&r.returns.length)?'<div class="cards">'+r.returns.map(metricCard).join('')+'</div>'
    :emptyBlock('💸','暂无股东回报数据','数据由关键指标提取从财报文本中抽取（股息 DIVIDENDS_PAID / 回购 SHARE_BUYBACK），按季度展示；点击右上角「🏗️ 构建数据」提取，无本地财报文件时会先自动下载。');
  h+=panel('股东回报','最近季度 · 回购 / 股息 · 构成为季度回购与股息','section:returns',retCtl,retBody);
  const cashBody=(r.cash&&r.cash.length)?cashRows(r.cash):emptyBlock('💰','暂无现金流数据','三大活动净额、FCF 与资本开支均取现金流量表与资产负债表（点击「收入和利润」的「🏗️ 构建档案」采集）；资本开支优先取财报文本提取的 ICS_CAPEX，缺失时回落到报表中的 CAPEX。');
  // 自由现金流：构建按钮始终展示，构建的是资本开支（ICS_CAPEX）关键指标。
  const cashCtl='季度数'+qstep('cashQuarters',4)+
    '<button class="btn primary" id="cashBuildBtn">🏗️ 构建数据</button>'+
    '<button class="btn" id="cashForceBtn">♻️ 强制构建</button>';
  h+=panel('自由现金流',(rp.latestPeriod||'')+' · 经营活动 / 投资活动 / 融资活动 / FCF / 资本开支 · 构成取现金流量表与资产负债表','section:cashflow',cashCtl,cashBody);
  $('#dashboard').innerHTML=h;
}

function openTrend(code,name){
  const s=seriesBy(code);
  if(!s||!s.series||!s.series.some(x=>x.value!=null)){warn('该指标暂无趋势数据',true);return}
  S.trend={code,name,series:s.series,unit:s.unit||'million'};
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
  const isPct=s.unit==='percent',vu=isPct?'%':'百万';
  const periods=pts.map(x=>x.period),vals=pts.map(x=>Number(x.value));
  // Ratio metrics move in percentage points, so their change line uses yoyPp.
  const yoys=pts.map(x=>{const v=isPct?(x.yoyPp!=null?x.yoyPp:x.yoy):x.yoy;return v==null?null:Number(v)});
  const qPts=pts.filter(p=>/^\\d{4}Q[1-4]$/.test(p.period));
  const qAvail=qPts.length>=4;
  $('#trendViewCtrl').style.display=qAvail?'':'none';
  if(!qAvail)$('#trendView').value='line';
  $('#trendChart').style.display='block';$('#trendMsg').classList.remove('show');
  if(typeof echarts==='undefined'){$('#trendMsg').classList.add('show');$('#trendMsg').textContent='图表库未加载（需要联网加载 ECharts）';return}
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
          '<div>'+esc(s.name||'')+'：<b>'+fmt(pt.value,s.unit)+'</b>'+(isPct?'':' 百万')+'</div>'+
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
    cells:periods.map(p=>{const x=(s.series||[]).find(v=>v.period===p);return {value:x?x.value:null,ratio:null}}),children:[]}));
  return {tree,periods,basis:'季度回购 / 股息金额',group:'returns'};
}
// 业务分部 构成：multi-layer segment tree (L1 -> L2 -> L3).
// Every segment is one group row (▼/▶ collapses its sub-tree); its own metric
// rows sit indented below it, then the child segment groups, recursively.
// The dropdown narrows the metric set — the segment hierarchy never changes.
const REPORTED_SEG_CODES=['REVENUE','GROSS_PROFIT','OPERATING_INCOME','ADJUSTED_EBITA'];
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
  const build=parent=>(byParent.get(parent)||[]).map(s=>{
    const children=build(s.code)
    return {code:s.code,name:s.name,kind:'group',segment:true,level:Number(s.level||1),rows:rowsOf(s),children}
  }).filter(g=>g.rows.length||g.children.length);
  const label=single?(sc.metricLabels?.[single]||single):null;
  return {
    tree:build('__root__'),periods,
    basis:label?'分部层级 · 仅看 '+label+'；点击分部名折叠下级':'分部层级 · 每行为分部，缩进行为该分部指标；点击分部名折叠下级',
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
  const srcPeriods=annual&&annualSrc.length?annualSrc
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
  const full=(richTree&&richTree.length)?richTree:reorderedTree(group,synthesizedTree(code,periodsDesc));
  // 现金流面板的每张卡片都有自己的构成口径：三大活动看自己的子树，
  // FCF 看「FCF = 经营现金流净额 − 资本开支」这条派生关系。
  const focused=group==='cashflow'?cashFocusedTree(code,full,periodsDesc):null;
  const tree=focused||full;
  const basis=group!=='cashflow'?'占营业收入比'
    :(code==='FREE_CASH_FLOW'||code==='CAPEX')?'自由现金流 = 经营现金流净额 − 资本开支；金额占总资产比按资产负债表口径'
    :'资产负债项占总资产比，现金流项占营业收入比；本表为年度（FY）口径';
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
/** One metric row: name cell (indented) + one cell per period. */
function compMetricRow(n,pad){
  const tc=n.trendCode||n.code;
  let html='<tr><td class="name-cell" style="padding-left:'+pad+'px">'+
    '<span class="toggle" style="cursor:default">·</span>'+
    '<span class="metric-link" data-ctrend="'+esc(tc)+'" data-cname="'+esc(n.name)+'">'+esc(n.name)+'</span>'+
    (n.derived?'<em class="tag-derived">派生</em>':'')+'</td>';
  for(const c of (n.cells||[])){
    // Composition cells carry YoY: percentage points for margins, percent for amounts.
    const delta=c.yoyPp!=null?Number(c.yoyPp).toFixed(2)+'pt':c.yoy!=null?Number(c.yoy).toFixed(1)+'%':null;
    const dy=c.yoyPp!=null?c.yoyPp:c.yoy;
    html+='<td><div class="c-val">'+fmt(c.value,n.unit)+'</div>'+
      (c.ratio!=null?'<div class="c-ratio">'+Number(c.ratio).toFixed(1)+'%</div>':'')+
      (delta!=null?'<div class="c-yoy '+(Number(dy)>=0?'up':'down')+'">'+delta+'</div>':'')+'</td>';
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
    const kids=(g.children||[]).length>0||(g.rows||[]).length>0;
    const coll=S.comp.collapsed.has(g.code);
    html+='<tr class="seg-group"><td class="name-cell" style="padding-left:'+groupPad+'px">'+
      (kids?'<span class="toggle" data-toggle="'+esc(g.code)+'">'+(coll?'▶':'▼')+'</span>':'<span class="toggle" style="cursor:default">·</span>')+
      '<span class="seg-group-name" data-toggle="'+esc(g.code)+'" title="点击折叠/展开下级分部「'+esc(g.name)+'」">'+esc(g.name)+'</span>'+
      '<em class="tag-derived">分部</em></td><td class="seg-group-cell" colspan="'+colCount+'"></td></tr>';
    if(coll)continue;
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
        html+=compMetricRow({...n,trendCode:n.trendCode||n.code},12+((n.indent!=null?n.indent:level-1)*18),kids?(coll?'▶':'▼'):null);
        if(kids&&!coll)walk(n.children,level+1);
      }
    };
    walk(tree,1);
  }
  html+='</tbody></table>';
  treeEl.innerHTML=html;
  const sel=$('#compMetric');
  if(sel)sel.addEventListener('change',()=>{S.comp.metric=sel.value;drawComp()});
  $('#compBasis').textContent='金额单位 '+cur()+'；'+root.basis+'；点击指标名称查看趋势';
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
  if(s&&s.series){S.trend.series=s.series;S.trend.unit=s.unit||S.trend.unit}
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
  if(r&&r.profile){$('#tickerInput').value=(r.profile.identity&&r.profile.identity.ticker)||'';load(r,null).then(()=>warn('✅ 已加载内置档案；点击「查询」可实时刷新',true))}
  else if(p&&p.identity){$('#tickerInput').value=p.identity.ticker||'';load(null,null,p).then(()=>warn('✅ 已加载内置档案；点击「查询」可实时刷新',true))}
});
</script></body></html>`

/**
 * Return the interactive page markup, optionally with an embedded profile so the
 * generated file works offline (file://) without the Host API.
 * @param {object} [profile] structured profile from profileData.buildRichProfile
 * @param {string} [title] page title override
 */
export function renderInteractivePage(profile, title) {
  let html = UI_HTML
  if (title) html = html.replace(/<title>[^<]*<\/title>/, '<title>' + String(title).replace(/[<>&]/g, '') + '</title>')
  if (profile && profile.identity) {
    const payload = '<script>window.__INVEST_PROFILE__=' + JSON.stringify(profile).replace(/</g, '\\u003c') + ';<\/script>'
    html = html.replace('</head>', payload + '</head>')
  }
  return html
}