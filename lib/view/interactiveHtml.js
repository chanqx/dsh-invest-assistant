/**
 * Interactive company-profile page (design: view layer).
 * Pure HTML template with embedded client script; no data access.
 * @module lib/view/interactiveHtml
 */

/** The single-page interactive dossier (five sections, trend/composition). */
export const UI_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>iAgent 财务分析 · 公司档案</title>
<script src="https://cdn.jsdelivr.net/npm/echarts@5.5.1/dist/echarts.min.js"><\/script>
<style>
:root{--up:#e04536;--down:#18a058;--muted:#8a94a6;--text:#1f2733;--border:#e5e8ef;--accent:#2563eb;--bg:#f4f6fa}
*{box-sizing:border-box;margin:0;padding:0}body{font-family:-apple-system,"PingFang SC","Microsoft YaHei","Segoe UI",sans-serif;background:var(--bg);color:var(--text);font-size:14px}
header{background:linear-gradient(135deg,#1e3a8a,#2563eb);color:#fff;padding:18px 28px;display:flex;align-items:center;gap:20px;flex-wrap:wrap}
header h1{font-size:19px;font-weight:600;white-space:nowrap}header h1 small{font-weight:400;opacity:.75;margin-left:8px;font-size:13px}
.search{display:flex;gap:8px;flex:1;min-width:280px;max-width:680px;flex-wrap:wrap}
.search input{flex:1;min-width:170px;padding:9px 14px;border-radius:8px;border:none;font-size:14px;outline:none}
.search select,.search button{padding:9px 14px;border-radius:8px;border:none;font-size:14px;cursor:pointer}
.search button{background:#f59e0b;color:#1f2733;font-weight:600}.search button:hover{background:#fbbf24}
.search .ghost{background:transparent;color:#fff;border:1px solid rgba(255,255,255,.55)}.search .ghost:hover{background:rgba(255,255,255,.15)}
.meta-line{padding:14px 28px 0;color:var(--muted);display:none;gap:18px;flex-wrap:wrap;align-items:center}.meta-line b{color:var(--text)}
.warnings{margin:12px 28px 0;padding:10px 14px;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;color:#92400e;display:none}.warnings.show{display:block}
.cards{padding:18px 28px;display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px}
.card{background:#fff;border:1px solid var(--border);border-radius:12px;padding:18px;box-shadow:0 1px 3px rgba(16,24,40,.06);display:flex;flex-direction:column;gap:10px}
.card-title{display:flex;align-items:center;justify-content:space-between}.card-title .name{font-size:15px;font-weight:600}.card-title .code{font-size:11px;color:var(--muted);background:#f1f4f9;border-radius:4px;padding:2px 6px}
.card-value{font-size:28px;font-weight:700;letter-spacing:-.5px}.card-value .unit{font-size:13px;font-weight:400;color:var(--muted);margin-left:6px}
.card-sub{display:flex;align-items:center;gap:10px;color:var(--muted);font-size:13px}
.yoy{font-size:13px;font-weight:600;padding:2px 8px;border-radius:20px;white-space:nowrap}.yoy.up{color:var(--up);background:rgba(224,69,54,.10)}.yoy.down{color:var(--down);background:rgba(24,160,88,.10)}.yoy.none{color:var(--muted);background:#f1f4f9}
.card-actions{display:flex;gap:8px;margin-top:auto;padding-top:8px;flex-wrap:wrap}
.btn{padding:6px 14px;border-radius:6px;border:1px solid var(--border);background:#fff;cursor:pointer;font-size:13px;color:var(--text)}.btn:hover{border-color:var(--accent);color:var(--accent)}.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}.btn.primary:hover{background:#1d4ed8}
.item-rows{display:flex;flex-direction:column;gap:8px}.item-row{display:flex;align-items:center;gap:8px;padding:8px 10px;background:#f8fafc;border-radius:8px;font-size:13px;flex-wrap:wrap}
.item-row .i-name{color:var(--muted);width:84px;flex-shrink:0}.item-row .i-val{font-weight:600;min-width:90px}.item-row .i-actions{margin-left:auto;display:flex;gap:6px}
.link-btn{background:none;border:none;color:var(--accent);cursor:pointer;font-size:12px;padding:0}.link-btn:hover{text-decoration:underline}
.empty{margin:60px auto;text-align:center;color:var(--muted);max-width:560px;line-height:1.9}
.footnote{padding:0 28px 30px;color:var(--muted);font-size:12px;line-height:1.8}
.section-title{padding:4px 28px 0}.section-title h3{font-size:15px;font-weight:600;display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}.section-title .section-sub{font-size:12px;font-weight:400;color:var(--muted)}
.modal-mask{display:none;position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:100;justify-content:center;align-items:flex-start;padding:40px 16px;overflow-y:auto}.modal-mask.show{display:flex}.modal-mask.above{z-index:200}
.modal{background:#fff;border-radius:14px;width:100%;max-width:1080px;padding:22px 24px;box-shadow:0 12px 40px rgba(0,0,0,.2)}
.modal-head{display:flex;align-items:center;gap:12px;margin-bottom:14px;flex-wrap:wrap}.modal-head h2{font-size:17px}.modal-head .ctrl{display:flex;align-items:center;gap:6px;font-size:13px;color:var(--muted)}
.modal-head select,.modal-head input{padding:5px 8px;border:1px solid var(--border);border-radius:6px;font-size:13px;outline:none}.modal-head .spacer{flex:1}
.close-btn{border:none;background:#f1f4f9;width:30px;height:30px;border-radius:50%;cursor:pointer;font-size:15px;color:var(--muted)}.close-btn:hover{background:#e5e8ef}
#trendChart{width:100%;height:420px}.modal-msg{padding:40px;text-align:center;color:var(--muted);display:none}.modal-msg.show{display:block}
.comp-wrap{border:1px solid var(--border);border-radius:10px;max-height:68vh;overflow:auto}.comp-table{width:100%;border-collapse:collapse;font-size:13px}
.comp-table th,.comp-table td{border-bottom:1px solid #f1f4f9;padding:7px 12px;text-align:right;white-space:nowrap}.comp-table thead th{background:#f8fafc;position:sticky;top:0;z-index:2;font-weight:600}
.comp-table .name-cell{text-align:left;position:sticky;left:0;background:#fff;z-index:1;box-shadow:2px 0 6px -4px rgba(0,0,0,.15)}.comp-table thead .name-col{text-align:left;position:sticky;left:0;z-index:3;background:#f8fafc;min-width:240px}
.comp-table tbody tr.target td{background:#eff6ff;font-weight:600}.c-val{font-weight:600}.c-ratio{font-size:11px;color:var(--muted);font-weight:400}.basis-hint{font-size:12px;color:var(--muted)}
.build-tip{font-size:12px;color:var(--muted);line-height:1.7;background:#f8fafc;border:1px solid var(--border);border-radius:8px;padding:8px 12px;margin-top:12px}
.build-box{border-radius:10px;padding:14px 16px;border:1px solid;margin-top:12px}.build-box.ok{background:#f0fdf4;border-color:#bbf7d0}.build-box.fail{background:#fef2f2;border-color:#fecaca}.build-status{font-size:15px;font-weight:600;margin-bottom:6px}.build-box.ok .build-status{color:var(--down)}.build-box.fail .build-status{color:var(--up)}
.md-body{font-size:13px;line-height:1.75;color:var(--text);overflow-x:auto;max-height:640px;overflow-y:auto}
.md-body h1{font-size:18px;font-weight:700;margin:2px 0 12px}
.md-body h2{font-size:15px;font-weight:700;margin:20px 0 8px;padding-bottom:6px;border-bottom:1px solid var(--border)}
.md-body h3{font-size:14px;font-weight:600;margin:14px 0 6px;color:#334155}
.md-body p{margin:6px 0}
.md-body ul{margin:6px 0 10px;padding-left:22px}
.md-body li{margin:3px 0}
.md-body strong{font-weight:700}
.md-body code{font:12px/1.5 ui-monospace,monospace;background:#f1f4f9;border-radius:4px;padding:1px 5px}
.md-table{width:100%;border-collapse:collapse;font-size:12.5px;margin:8px 0 14px}
.md-table th,.md-table td{border:1px solid var(--border);padding:6px 10px;text-align:left;white-space:nowrap}
.md-table thead th{background:#f8fafc;font-weight:600;position:sticky;top:0}
.md-table .md-num{text-align:right;font-variant-numeric:tabular-nums}
.md-table tbody tr:nth-child(even){background:#fcfdff}
</style></head><body>
<header><h1>📊 iAgent 财务分析<small>核心指标 · 趋势 · 构成</small></h1><div class="search">
<input id="tickerInput" placeholder="输入股票代码，如 00700 / BABA / 600519" value="00700">
<select id="rangeQ"><option value="8">8 季度</option><option value="16" selected>16 季度</option><option value="24">24 季度</option><option value="36">36 季度</option><option value="48">48 季度</option></select>
<select id="rangeY"><option value="1">1 年</option><option value="3">3 年</option><option value="5">5 年</option><option value="8" selected>8 年</option></select>
<button id="searchBtn">查询</button><button class="ghost" id="buildBtn">🏗️ 构建档案</button><button class="ghost" id="forceBtn" title="忽略缓存，强制重新采集并刷新全部数据">♻️ 强制构建</button><span id="topStatus" style="color:#fffbeb;font-size:12px;white-space:nowrap"></span></div></header>
<div class="meta-line" id="metaLine"></div><div class="warnings" id="warningsBox"></div>
<div id="dashboard"><div class="empty">输入股票代码并点击「查询」：核心指标展示最近季度数值与同比；点击「趋势」看折线图，「构成」看历年表格；点击「构建档案」拉取三大表、分部、股东回报与 FCF 分析。</div></div>
<div class="footnote" id="footnote" style="display:none">说明：金额单位百万原币种；红涨绿跌；趋势弹窗支持「连续趋势 / 同季度跨年对比」；构成表小字为同比。数据以本地 fin.db 为准，库中不足时查询自动补采。</div>
<div class="modal-mask" id="trendModal"><div class="modal"><div class="modal-head"><h2 id="trendTitle">趋势</h2><span class="ctrl" id="trendViewCtrl">视图<select id="trendView"><option value="line">连续趋势</option><option value="quarter">同季度对比</option></select></span><span class="spacer"></span><button class="close-btn" data-close="trendModal">✕</button></div><div id="trendChart"></div><div class="modal-msg" id="trendMsg"></div></div></div>
<div class="modal-mask" id="compModal"><div class="modal"><div class="modal-head"><h2 id="compTitle">构成</h2><span class="basis-hint" id="compBasis"></span><span class="spacer"></span><button class="close-btn" data-close="compModal">✕</button></div><div class="comp-wrap" id="compTree"></div><div class="modal-msg" id="compMsg"></div></div></div>
<div class="modal-mask" id="buildModal"><div class="modal" style="max-width:560px"><div class="modal-head"><h2>🏗️ 构建公司信息库</h2><span class="spacer"></span><button class="close-btn" data-close="buildModal">✕</button></div><div class="item-rows"><div class="item-row"><span class="i-name">股票代码</span><input id="buildTicker" placeholder="如 00700 / BABA" style="flex:1;padding:7px 10px;border:1px solid var(--border);border-radius:6px"></div><div class="item-row"><span class="i-name">季度数</span><input type="number" id="buildQ" min="4" max="48" value="16" style="width:80px;padding:7px;border:1px solid var(--border);border-radius:6px"></div></div><div class="card-actions" style="padding:16px 0 0"><button class="btn primary" id="buildRunBtn">开始构建</button></div><div class="build-tip">将拉取三大表、分部、股东回报与 FCF 分析，全部入库 fin.db；构建完成后页面自动刷新。</div><div class="modal-msg" id="buildMsg"></div><div id="buildResult"></div></div></div>
<script>
const $=s=>document.querySelector(s),$$=s=>[...document.querySelectorAll(s)];
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const S={data:null,rich:null,chart:null,trend:{code:null,name:null,series:null,unit:'million'},comp:{code:null,name:null,collapsed:new Set()}};
const BASE=window.__INVEST_API_BASE__||(location.protocol==='file:'?'http://127.0.0.1:3080':location.origin);
function fmt(v,u){if(v==null||v==='')return '—';const n=Number(v);if(!Number.isFinite(n))return '—';return u==='percent'?n.toFixed(2)+'%':n.toLocaleString('en-US',{maximumFractionDigits:1})}
function yoyTag(y){if(y==null)return '<span class="yoy none">同比 —</span>';const n=Number(y),c=n>=0?'up':'down',a=n>=0?'▲':'▼';return '<span class="yoy '+c+'">同比 '+a+' '+Math.abs(n).toFixed(1)+'%</span>'}
// Percentage-point change tag, used by ratio metrics (毛利率 / 营业利润率 / 净利率).
function ppTag(v){if(v==null)return '<span class="yoy none">同比 —</span>';const n=Number(v),c=n>=0?'up':'down',a=n>=0?'▲':'▼';return '<span class="yoy '+c+'">同比 '+a+' '+Math.abs(n).toFixed(2)+'pp</span>'}
/** Lightweight, dependency-free Markdown renderer for report text. */
function mdInline(t){
  return String(t).replace(/\x60([^\x60]+)\x60/g,'<code>$1</code>').replace(/[*][*]([^*]+)[*][*]/g,'<strong>$1</strong>');
}
function mdSplit(line){
  let t=String(line).trim();
  if(t.startsWith('|'))t=t.slice(1);
  if(t.endsWith('|'))t=t.slice(0,-1);
  return t.split('|').map(x=>x.trim());
}
function mdSep(line){
  const t=String(line||'').trim();
  return t.startsWith('|')&&t.endsWith('|')&&t.includes('-')&&/^[\s|:-]+$/.test(t);
}
function mdAligns(line){
  return mdSplit(line).map(s=>/^:.*:$/.test(s)?'center':/:$/.test(s)?'right':/^:/.test(s)?'left':'');
}
function renderMarkdown(md){
  if(!md)return '';
  // Split on LF and strip trailing CR; avoids regex escapes inside a template literal.
  const lines=String(md).split(String.fromCharCode(10)).map(x=>x.replace(String.fromCharCode(13),''));
  let out='',i=0;
  const isHeading=l=>/^#{1,6}[ \t]+/.test(l.trim());
  const isList=l=>/^[-*][ \t]+/.test(l.trim());
  const isTable=(k)=>lines[k]&&lines[k].trim().startsWith('|')&&lines[k+1]&&mdSep(lines[k+1]);
  while(i<lines.length){
    const t=lines[i].trim();
    if(!t){i++;continue;}
    const h=/^(#{1,6})[ \t]+(.*)$/.exec(t);
    if(h){const n=Math.min(h[1].length,3);out+='<h'+n+'>'+mdInline(esc(h[2]))+'</h'+n+'>';i++;continue;}
    if(isTable(i)){
      const head=mdSplit(t),aligns=mdAligns(lines[i+1]);
      const th=head.map((c,j)=>'<th'+(aligns[j]?' style="text-align:'+aligns[j]+'"':'')+'>'+mdInline(esc(c))+'</th>').join('');
      i+=2;let body='';
      while(i<lines.length&&lines[i].trim().startsWith('|')){
        body+='<tr>'+mdSplit(lines[i]).map((c,j)=>'<td'+(aligns[j]?' style="text-align:'+aligns[j]+'"':'')+'>'+mdInline(esc(c))+'</td>').join('')+'</tr>';
        i++;
      }
      out+='<table class="md-table"><thead><tr>'+th+'</tr></thead><tbody>'+body+'</tbody></table>';
      continue;
    }
    if(isList(t)){
      let items=[];
      while(i<lines.length&&isList(lines[i])){items.push('<li>'+mdInline(esc(lines[i].trim().replace(/^[-*][ \t]+/,'')))+'</li>');i++;}
      out+='<ul>'+items.join('')+'</ul>';
      continue;
    }
    // Paragraph: always consume at least one line so unrecognised syntax cannot loop forever.
    let para=[];
    do{
      para.push(lines[i].trim());i++;
    }while(i<lines.length&&lines[i].trim()&&!isHeading(lines[i])&&!isList(lines[i])&&!isTable(i));
    out+='<p>'+mdInline(esc(para.join(' ')))+'</p>';
  }
  return out;
}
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
  const unit=isPct?'pp':'%';
  return {type:'value',name:isPct?'同比(pp)':'同比%',min:-cap,max:cap,axisLabel:{formatter:'{value}'+unit},splitLine:{show:false}};
}
// Period key for chronological ordering (FY last within its year).
function pkey(p){const t=String(p||'');let fy=null,q=null;const m=t.match(/^FY(\\d{4})$/);if(m){fy=+m[1];q=5}else{const n=t.match(/(\\d{4})Q([1-4])/);if(n){fy=+n[1];q=+n[2]}else{const h=t.match(/(\\d{4})H([12])/);if(h){fy=+h[1];q=+h[2]*2}}}return fy==null?-1e12:fy*10+(q??0)}
function ascBy(list){return [...(list||[])].sort((a,b)=>pkey(a.period)-pkey(b.period))}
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
    const ocf=pickT('OPERATING_CF'),fcf=pickT('FREE_CASH_FLOW'),cap=pickT('CAPEX');
    if(ocf)cash.push({code:'OPERATING_CF',name:'经营现金流 OCF',unit:'million',series:ocf.series});
    if(fcf)cash.push({code:'FREE_CASH_FLOW',name:'自由现金流 FCF',unit:'million',series:fcf.series});
    if(cap)cash.push({code:'CAPEX',name:'资本开支',unit:'million',series:cap.series});
  }
  return {periods,returns,cash,segments:r.segmentCards||[],segmentMarkdown:r.segmentMarkdown||'',compositions:r.compositions||null,p,cd,sr}
}
let N=null;
function allSeries(){
  if(!N)return [];
  const out=[],push=(code,name,unit,series,group)=>{if(series&&series.length&&series.some(x=>x.value!=null))out.push({code,name,unit:unit||'million',series,group})};
  for(const m of (S.data?.revenueProfit?.trend?.metrics||[]))push(m.code,m.label||m.name,m.unit,ascBy(m.series),'rp');
  for(const m of (S.data?.cashDebt?.trend?.metrics||[]))push(m.code,m.label||m.name,m.unit,ascBy(m.series),'cd');
  for(const m of N.returns)push(m.code,m.name,m.unit,ascBy(m.series),'ret');
  for(const m of N.cash)push(m.code,m.name,m.unit,ascBy(m.series),'cash');
  for(const c of N.segments)for(const pt of (c.points||[]))push(c.segmentCode+':'+pt.code,c.segmentName+' · '+pt.name,pt.unit,ascBy(pt.series),'seg');
  return out;
}
function seriesBy(code){return allSeries().find(s=>s.code===code)||null}
async function load(rich,build,profileFallback){
  S.rich=rich||null;
  S.data=(rich&&rich.profile)||profileFallback||S.data;
  if(!S.data){warn('无可用数据',true);return}
  const p=S.data,id=p.identity||{};
  const meta=$('#metaLine');meta.style.display='flex';
  meta.innerHTML='<span>公司：<b>'+esc(id.ticker||'')+'</b></span><span>市场：<b>'+esc(id.market||'')+'</b></span><span>金额单位：<b>'+esc(cur())+'</b></span><span>最新季度：<b>'+esc(p.revenueProfit?.latestPeriod||'')+'</b></span>';
  $('#footnote').style.display='block';
  // Warnings always mirror the CURRENT build: clear the previous batch first.
  const bw=(build&&build.warnings)||[];
  if(bw.length)warn('⚠️ '+bw.map(esc).join('<br>⚠️ '),true);
  else warn('',false);
  N=normalize();render();
}
async function query(){
  const t=$('#tickerInput').value.trim();
  if(!t){$('#topStatus').textContent='请先输入股票代码';return}
  const btn=$('#searchBtn');btn.disabled=true;$('#topStatus').textContent='⏳ 查询中…';
  $('#dashboard').innerHTML='<div class="empty">⏳ 正在查询 '+esc(t)+' …（首次查询可能触发数据采集，请稍候）</div>';
  try{
    const d=await api('/invest/api/profile?ticker='+encodeURIComponent(t)+'&quarters='+$('#rangeQ').value+'&years='+$('#rangeY').value);
    if(!d.ok)throw new Error(d.error||'查询失败');
    await load({profile:d.profile,...d.rich},d.build);
    $('#topStatus').textContent='✅ 查询完成';
  }catch(e){
    const emb=(window.__INVEST_RICH__||{})[String(t).toUpperCase()];
    if(emb&&emb.profile){await load(emb,null);warn('⚠️ 实时接口未就绪，已显示内置档案（'+esc(e.message)+'）',true);$('#topStatus').textContent='显示内置档案'}
    else{$('#dashboard').innerHTML='<div class="empty">查询失败：'+esc(e.message)+'</div>';$('#topStatus').textContent='❌ 查询失败'}
  }finally{btn.disabled=false}
}
async function buildAll(){
  const t=$('#buildTicker').value.trim()||$('#tickerInput').value.trim();
  if(!t){$('#buildMsg').classList.add('show');$('#buildMsg').textContent='请输入股票代码';return}
  $('#buildMsg').classList.add('show');
  $('#buildMsg').innerHTML='⏳ 构建中…<br>① 拉取三大表与财务指标 → ② 提取业务分部 → ③ 股东回报（回购/股息）→ ④ 自由现金流钩稽分析<br>全部数据写入 fin.db，首次构建可能需要数分钟，请勿关闭页面。';
  $('#topStatus').textContent='⏳ 构建中…';$('#buildRunBtn').disabled=true;
  try{
    const d=await api('/invest/api/profile?ticker='+encodeURIComponent(t)+'&quarters='+$('#buildQ').value+'&years=8');
    if(!d.ok)throw new Error(d.error||'构建失败');
    $('#buildModal').classList.remove('show');$('#tickerInput').value=t;
    await load({profile:d.profile,...d.rich},d.build);
    $('#topStatus').textContent='✅ 构建完成';
    $('#buildResult').innerHTML='<div class="build-box ok"><div class="build-status">✅ 构建完成</div><div class="build-msg">'+esc(d.build?.message||'')+'</div></div>';
  }catch(e){$('#buildMsg').textContent='构建失败：'+e.message;$('#topStatus').textContent='❌ 构建失败'}
  finally{$('#buildRunBtn').disabled=false}
}
function metricCard(m){
  const u=m.unit||'million',nm=m.name||m.label||m.code;
  const arr=ascBy((m.series||[]).filter(x=>x.value!=null));
  const latest=arr[arr.length-1]||{};
  const yoy=latest.yoy!=null?latest.yoy:(arr.length>1&&arr[arr.length-2].value?((latest.value-arr[arr.length-2].value)/Math.abs(arr[arr.length-2].value)*100):null);
  // Margin metrics already are percentages: their YoY is expressed in percentage points.
  const isPct=u==='percent';
  const tag=isPct?ppTag(latest.yoyPp!=null?latest.yoyPp:yoy):yoyTag(yoy);
  return '<div class="card"><div class="card-title"><span class="name">'+esc(nm)+'</span><span class="code">'+esc(m.code)+'</span></div>'+
    '<div class="card-value">'+fmt(latest.value,u)+'<span class="unit">'+(isPct?'':'百万')+'</span></div>'+
    '<div class="card-sub">'+tag+'<span>'+(latest.period?esc(latest.period):'')+'</span></div>'+
    '<div class="card-actions"><button class="btn primary" data-trend="'+esc(m.code)+'" data-name="'+esc(nm)+'">📈 趋势图</button>'+
    '<button class="btn" data-comp="'+esc(m.code)+'" data-name="'+esc(nm)+'">🧩 构成</button></div></div>';
}
function sectionHTML(title,sub,metrics,compCode){
  if(!metrics||!metrics.length)return '';
  const btn=compCode?'<button class="link-btn" data-comp="'+esc(compCode)+'" data-name="'+esc(title)+'">🧩 板块构成</button>':'';
  return '<div class="section-title"><h3>'+esc(title)+'<span class="section-sub">'+esc(sub||'')+'</span>'+btn+'</h3></div><div class="cards">'+metrics.map(metricCard).join('')+'</div>';
}
function render(){
  const p=S.data||{},r=N||{},rp=p.revenueProfit||{},cd=p.cashDebt||{};
  let h='';
  const rpMetrics=['REVENUE','OPERATING_INCOME','NET_INCOME','GROSS_MARGIN','OPERATING_MARGIN','NET_MARGIN']
    .map(code=>allSeries().find(s=>s.code===code)).filter(Boolean);
  h+=sectionHTML('收入和利润',(rp.latestPeriod||'')+' · 最近季度 · 构成仅含利润表指标',rpMetrics,'section:income');
  if(r.segments&&r.segments.length){
    h+='<div class="section-title"><h3>业务分部<span class="section-sub">顶级分部最近季度 · 构成查看分部层级数据</span><button class="link-btn" data-comp="section:segment" data-name="业务分部">🧩 板块构成</button></h3></div><div class="cards">';
    for(const c of r.segments){
      let rows='';
      for(const pt of (c.points||[])){
        rows+='<div class="item-row"><span class="i-name">'+esc(pt.name)+'</span><span class="i-val">'+fmt(pt.value,'million')+'<span class="unit">百万</span></span>'+yoyTag(pt.yoy)+
          '<span class="i-actions"><button class="link-btn" data-trend="'+esc(c.segmentCode+':'+pt.code)+'" data-name="'+esc(c.segmentName+' · '+pt.name)+'">趋势</button>'+
          '<button class="link-btn" data-comp="'+esc(c.segmentCode+':'+pt.code)+'" data-name="'+esc(c.segmentName+' · '+pt.name)+'">构成</button></span></div>';
      }
      h+='<div class="card"><div class="card-title"><span class="name">'+esc(c.segmentName)+'</span><span class="code">'+(c.period?'分部 · '+esc(c.period):'分部')+'</span></div><div class="item-rows">'+rows+'</div></div>';
    }
    h+='</div>';
  }else{
    h+='<div class="section-title"><h3>业务分部<span class="section-sub">暂无业务分部数据</span></h3></div>'+
       '<div style="padding:0 28px 12px"><div class="card"><div class="build-tip">未在本地财报中解析到分部数据。点击顶部「🏗️ 构建档案」将自动尝试提取分部并写入 fin.db（需 <code>financial_reports/'+esc(p.identity?.ticker||'')+'</code> 下存在含表格的 HTML 财报）。</div></div></div>';
  }
  h+=sectionHTML('股东回报','最近年度 · 回购 / 股息 · 构成为年度回购与股息',r.returns||[],'section:returns');
  h+=sectionHTML('自由现金流',(rp.latestPeriod||'')+' · OCF / FCF / 资本开支 · 构成取现金流量表与资产负债表',r.cash||[],'section:cashflow');
  const fcfMd=cd.fcfChange?.markdown||'';
  h+='<div class="section-title"><h3>自由现金流变化分析<span class="section-sub">经营 / 投资 / 融资 三流钩稽</span></h3></div><div style="padding:0 28px 24px"><div class="card">'+
     (fcfMd?'<div class="md-body">'+renderMarkdown(fcfMd)+'</div>':'<div class="build-tip">暂无 FCF 变化分析（需先构建档案）。</div>')+'</div></div>';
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
  const pts=ascBy((s.series||[]).filter(x=>x.value!=null));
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
  if($('#trendView').value==='quarter'&&qAvail){
    const cols={1:'#2563eb',2:'#18a058',3:'#f59e0b',4:'#e04536'};
    const years=[...new Set(qPts.map(p=>p.period.slice(0,4)))].sort();
    const lk={};qPts.forEach(p=>lk[p.period]=p);
    S.chart.setOption({
      title:{text:'分季度视图：同季度跨年对比（tooltip 含同比）',textStyle:{fontSize:12,fontWeight:'normal',color:'#8a94a6'},left:'center',top:24},
      tooltip:{trigger:'axis'},
      legend:{data:['Q1','Q2','Q3','Q4'],top:0},
      grid:{left:60,right:30,top:60,bottom:40},
      xAxis:{type:'category',data:years,name:'年份'},
      yAxis:{type:'value',name:vu,scale:true},
      series:[1,2,3,4].map(q=>({name:'Q'+q,type:'line',connectNulls:true,symbolSize:7,
        lineStyle:{width:2.5,color:cols[q]},itemStyle:{color:cols[q]},
        data:years.map(y=>{const pp=lk[y+'Q'+q];return pp?Number(pp.value):null})}))
    },true);
  }else{
    S.chart.setOption({
      tooltip:{trigger:'axis'},legend:{data:['数值('+vu+')','同比(%)'],top:0},
      grid:{left:60,right:60,top:40,bottom:60},
      xAxis:{type:'category',data:periods,axisLabel:{rotate:45}},
      yAxis:[{type:'value',name:vu,scale:true},yoyAxis(yoys,isPct)],
      series:[
        {name:'数值('+vu+')',type:'line',smooth:true,data:vals,lineStyle:{width:2.5,color:'#2563eb'},itemStyle:{color:'#2563eb'},areaStyle:{color:'rgba(37,99,235,.08)'}},
        // Outliers stay visible as points but are clipped out of the axis range, so a
        // single 2000%+ quarter cannot flatten every other reading.
        {name:isPct?'同比(pp)':'同比(%)',type:'line',yAxisIndex:1,data:yoys.map(v=>cappedYoy(v,yoyCap(yoys))),lineStyle:{width:2,type:'dashed',color:'#f59e0b'},itemStyle:{color:'#f59e0b'},
         markPoint:{symbolSize:34,label:{formatter:'异常'},data:yoys.map((v,i)=>({value:Number(v),coord:[periods[i],cappedYoy(v,yoyCap(yoys))],name:periods[i]})).filter(x=>Number.isFinite(x.value)&&Math.abs(x.value)>yoyCap(yoys))}}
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
// 股东回报 构成：only annual buyback / dividend rows (no statement items).
function returnsTree(){
  const series=N.returns||[];
  const periods=ascBy((series[0]?.series)||[]).map(x=>x.period);
  const tree=series.map(s=>({code:s.code,name:s.name,unit:s.unit||'million',derived:false,trendCode:s.code,
    cells:periods.map(p=>{const x=(s.series||[]).find(v=>v.period===p);return {value:x?x.value:null,ratio:null}}),children:[]}));
  return {tree,periods,basis:'年度回购 / 股息金额',group:'returns'};
}
// 业务分部 构成：hierarchical segment tree (L1 -> L2 -> L3).
// 业务分部 构成。
// Default view: flat, one row per (segment × metric) so every metric is visible
// without switching. The dropdown keeps the single-metric hierarchical view.
function segmentTree(){
  const sc=S.rich&&S.rich.segmentComposition;
  if(!sc||!sc.segments||!sc.segments.length)return {tree:[],periods:[],basis:'分部层级',group:'segment'};
  const periods=ascBy((sc.periods||[]).map(p=>({period:p}))).map(x=>x.period);
  const metrics=(sc.metrics||[]).filter(Boolean);
  const wanted=S.comp.metric;
  const single=(wanted&&metrics.includes(wanted))?wanted:null;
  const byParent=new Map();
  for(const s of sc.segments){const k=s.parent||'__root__';if(!byParent.has(k))byParent.set(k,[]);byParent.get(k).push(s)}
  const valueAt=(s,code,p)=>{const m=(s.metrics||[]).find(x=>x.code===code);if(!m)return null;const i=(sc.periods||[]).indexOf(p);return i<0?null:(m.values[i]??null)};
  const hasAny=(s,code)=>(s.metrics||[]).some(m=>m.code===code&&m.values.some(v=>v!=null));
  const lvl=s=>Number(s.level||1);
  // Hierarchical single-metric view.
  const buildSingle=parent=>(byParent.get(parent)||[]).map(s=>({
    code:s.code,name:s.name,unit:'million',derived:false,trendCode:s.code+':'+single,
    cells:periods.map(p=>({value:valueAt(s,single,p),ratio:null})),
    children:buildSingle(s.code),
  }));
  // Flat multi-metric view: one row per segment-metric pair, in segment order.
  const flat=[];
  for(const s of sc.segments){
    for(const code of metrics){
      if(!hasAny(s,code))continue;
      flat.push({
        code:s.code+'::'+code,
        name:s.name+' · '+(sc.metricLabels?.[code]||code),
        unit:'million',derived:false,trendCode:s.code+':'+code,
        indent:(lvl(s)-1),
        cells:periods.map(p=>({value:valueAt(s,code,p),ratio:null})),
        children:[],
      });
    }
  }
  if(single){
    return {tree:buildSingle('__root__'),periods,basis:'分部层级（'+(sc.metricLabels?.[single]||single)+'）',group:'segment',metrics,metricLabels:sc.metricLabels||{},activeMetric:single,flat:false};
  }
  return {tree:flat,periods,basis:'按分部平铺（收入 / 毛利 等全部指标）',group:'segment',metrics,metricLabels:sc.metricLabels||{},activeMetric:'',flat:true};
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
function compRoot(){
  const code=S.comp.code,group=compBase(code);
  if(group==='returns')return returnsTree();
  if(group==='segment')return segmentTree();
  const periodsAsc=ascBy(((N&&N.periods)||[]).map(p=>({period:p}))).map(x=>x.period);
  const richTree=S.rich&&S.rich.compositions?S.rich.compositions[group]:null;
  const tree=(richTree&&richTree.length)?richTree:reorderedTree(group,synthesizedTree(code,periodsAsc));
  const basis=group==='cashflow'?'资产负债表项占总资产比，现金流项占营业收入比':'占营业收入比';
  return {tree,periods:periodsAsc,basis,group};
}
function openComp(code,name){
  S.comp={code,name,collapsed:new Set(),metric:null};
  $('#compModal').classList.add('show');
  $('#compTitle').textContent=name+'（'+code+'）· 构成';
  drawComp();
}
function drawComp(){
  const treeEl=$('#compTree'),msg=$('#compMsg');
  const s=seriesBy(S.comp.code);
  const root=compRoot(),tree=root.tree;
  const periods=ascBy((root.periods||[]).map(p=>({period:p}))).map(x=>x.period);
  if(!periods.length){treeEl.innerHTML='';msg.classList.add('show');msg.textContent='暂无构成数据';return}
  let html='';
  if(root.group==='segment'&&root.metrics&&root.metrics.length>0){
    html+='<div style="padding:0 0 10px;display:flex;gap:8px;align-items:center;font-size:13px;color:#8a94a6">查看方式<select id="compMetric">'+
      '<option value=""'+(root.activeMetric?'':' selected')+'>全部分部平铺</option>'+
      root.metrics.map(mc=>'<option value="'+esc(mc)+'"'+(mc===root.activeMetric?' selected':'')+'>仅看 '+esc(root.metricLabels?.[mc]||mc)+'（分层）</option>').join('')+
      '</select></div>';
  }
  const nameCol=root.group==='segment'?(root.flat?'业务分部 · 指标（平铺）':'业务分部（分层）'):root.group==='returns'?'指标（年度）':'指标（分层）';
  html+='<table class="comp-table"><thead><tr><th class="name-col">'+nameCol+'</th>'+periods.map(p=>'<th>'+esc(p)+'</th>').join('')+'</tr></thead><tbody>';
  if(root.group!=='returns'&&root.group!=='segment'&&s&&s.series&&s.series.length){
    const ser=ascBy(s.series);
    html+='<tr class="target"><td class="name-cell">'+esc(s.name)+'</td>'+periods.map(p=>{
      const x=ser.find(v=>v.period===p);
      const yy=x&&x.yoyPp!=null?'<div class="c-yoy '+(x.yoyPp>=0?'up':'down')+'">'+Number(x.yoyPp).toFixed(2)+'pp</div>':x&&x.yoy!=null?'<div class="c-yoy '+(x.yoy>=0?'up':'down')+'">'+Number(x.yoy).toFixed(1)+'%</div>':'';
      return '<td><div class="c-val">'+fmt(x&&x.value,s.unit)+'</div>'+yy+'</td>';
    }).join('')+'</tr>';
  }
  const walk=(nodes,level)=>{
    for(const n of nodes||[]){
      const kids=(n.children||[]).length>0,coll=S.comp.collapsed.has(n.code);
      const tc=n.trendCode||n.code;
      const pad=12+((n.indent!=null?n.indent:level-1)*18);
      html+='<tr><td class="name-cell" style="padding-left:'+pad+'px">'+
        (kids?'<span class="toggle" data-toggle="'+esc(n.code)+'">'+(coll?'▶':'▼')+'</span>':'<span class="toggle" style="cursor:default">·</span>')+
        '<span class="metric-link" data-ctrend="'+esc(tc)+'" data-cname="'+esc(n.name)+'">'+esc(n.name)+'</span>'+(n.derived?'<em>[派生]</em>':'')+'</td>'+
        periods.map((p,i)=>{
          const c=(n.cells&&n.cells[i])||{};
          return '<td><div class="c-val">'+fmt(c.value,n.unit)+'</div>'+(c.ratio!=null?'<div class="c-ratio">'+Number(c.ratio).toFixed(1)+'%</div>':'')+'</td>';
        }).join('')+'</tr>';
      if(kids&&!coll)walk(n.children,level+1);
    }
  };
  walk(tree,1);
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
$('#buildBtn').addEventListener('click',()=>{$('#buildTicker').value=$('#tickerInput').value.trim();$('#buildModal').classList.add('show')});
// Force build: skip the local cache and re-fetch everything for this ticker.
$('#forceBtn').addEventListener('click',async()=>{
  const t=$('#tickerInput').value.trim();
  if(!t){$('#topStatus').textContent='请先输入股票代码';return}
  const btn=$('#forceBtn');btn.disabled=true;$('#topStatus').textContent='⏳ 强制构建中…';
  try{
    const d=await api('/invest/api/profile?ticker='+encodeURIComponent(t)+'&quarters='+$('#rangeQ').value+'&years='+$('#rangeY').value+'&force=1');
    if(!d.ok)throw new Error(d.error||'强制构建失败');
    await load({profile:d.profile,...d.rich},d.build);
    $('#topStatus').textContent='✅ 强制构建完成';
  }catch(e){$('#topStatus').textContent='❌ '+e.message}
  finally{btn.disabled=false}
});
$('#buildRunBtn').addEventListener('click',buildAll);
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
  if(r&&r.profile){$('#tickerInput').value=(r.profile.identity&&r.profile.identity.ticker)||'';load(r,null).then(()=>warn('✅ 已加载内置档案；点击「查询」或「构建档案」可实时刷新',true))}
  else if(p&&p.identity){$('#tickerInput').value=p.identity.ticker||'';load(null,null,p).then(()=>warn('✅ 已加载内置档案；点击「查询」或「构建档案」可实时刷新',true))}
});
</script></body></html>`

/**
 * Return the interactive page markup, optionally with an embedded profile so the
 * generated file works offline (file://) without the Host API.
 * @param {object} [profile] structured profile from companyProfile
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
