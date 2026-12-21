/**
 * Client-side script for the strategy tab.
 *
 * Appended to the main page script (same scope), so it reuses `api`, `esc`, `$`
 * and `fmt` instead of re-declaring them. It owns three things: the tab switch,
 * the parameter grid rendered from `/invest/api/strategy/list` (so knobs are
 * never hard-coded in the page) and the result view with the per-period table.
 * @module lib/interaction/view/ui/interactiveStrategyClient
 */

export const STRATEGY_SCRIPT = `
// ---- 交易策略 tab -----------------------------------------------------------
const ST={list:[],current:null,params:{},run:null,result:null,mode:'backtest',explain:null};
const ST_METRICS=[
  ['totalReturnPct','总收益','percent'],['cagrPct','年化收益','percent'],['maxDrawdownPct','最大回撤','percent'],
  ['sharpe','夏普','num'],['exposurePct','风险暴露','percent'],['winRatePct','胜率','percent'],
  ['tradeCount','交易笔数','int'],['profitFactor','盈亏比','num'],['benchmarkReturnPct','买入持有','percent'],
  ['finalEquity','期末权益','money']
];
function stEl(id){return document.getElementById(id)}
function stFmt(v,kind){
  if(v==null||v==='')return '—';
  const n=Number(v);
  if(!Number.isFinite(n))return '—';
  if(kind==='percent')return n.toFixed(2)+'%';
  if(kind==='int')return String(Math.round(n));
  if(kind==='money')return n.toLocaleString('en-US',{maximumFractionDigits:0});
  return n.toFixed(2);
}
function stPct(v){return v==null?'—':(Number(v)>=0?'+':'')+Number(v).toFixed(2)+'%'}
/** Read a dotted path out of the nested defaults object. */
function stPath(obj,path){
  return String(path).split('.').reduce((acc,key)=>acc==null?undefined:acc[key],obj);
}
function stSetPath(obj,path,value){
  const parts=String(path).split('.');
  let node=obj;
  for(let i=0;i<parts.length-1;i+=1){if(!node[parts[i]])node[parts[i]]={};node=node[parts[i]]}
  node[parts[parts.length-1]]=value;
}
/** Tab switch: the profile view stays mounted, only visibility changes. */
function stShowTab(name){
  for(const b of document.querySelectorAll('#mainTabs .tab'))b.classList.toggle('active',b.dataset.tab===name);
  const fin=stEl('tab-finance'),ss=stEl('tab-stockscreen'),stg=stEl('tab-strategy'),co=stEl('tab-companies');
  if(co)co.hidden=name!=='companies';
  if(fin)fin.hidden=name!=='finance';
  if(ss)ss.hidden=name!=='stockscreen';
  if(stg)stg.hidden=name!=='strategy';
  document.body.dataset.tab=name;
  if(name==='strategy'&&!ST.list.length)stLoad();
  if(name==='stockscreen'&&!SS.loaded&&typeof ssLoadCatalog==='function')ssLoadCatalog();
}
function stRenderMenu(){
  const box=stEl('strategyMenu');if(!box)return;
  box.innerHTML=ST.list.map(s=>
    '<button class="menu-item'+(s.id===ST.current?' active':'')+'" data-strategy="'+esc(s.id)+'">'+
    '<span class="mi-name">'+esc(s.name)+'</span><span class="mi-id">'+esc(s.id)+'</span></button>').join('');
}
function stParamInput(spec,value){
  const id='stp_'+spec.key.replace(/\\./g,'_');
  if(spec.type==='bool'){
    return '<label class="field-block field-check"><input id="'+id+'" type="checkbox" data-key="'+esc(spec.key)+'" data-type="bool"'+(value?' checked':'')+'><span>'+esc(spec.label)+'</span></label>';
  }
  if(spec.type==='enum'){
    const opts=(spec.options||[]).map(o=>'<option value="'+esc(o)+'"'+(String(value)===String(o)?' selected':'')+'>'+esc(o)+'</option>').join('');
    return '<label class="field-block">'+esc(spec.label)+'<select id="'+id+'" data-key="'+esc(spec.key)+'" data-type="enum">'+opts+'</select></label>';
  }
  const step=spec.type==='int'?1:0.1;
  return '<label class="field-block">'+esc(spec.label)+
    '<input id="'+id+'" type="number" data-key="'+esc(spec.key)+'" data-type="'+spec.type+'" step="'+step+'"'+
    (spec.min!=null?' min="'+spec.min+'"':'')+(spec.max!=null?' max="'+spec.max+'"':'')+' value="'+esc(value)+'"></label>';
}
function stRenderParams(){
  const box=stEl('stParams');if(!box)return;
  const strategy=ST.list.find(s=>s.id===ST.current);
  if(!strategy){box.innerHTML='';return}
  const specs=strategy.paramSpecs||[],defaults=strategy.defaults||{};
  box.innerHTML=specs.map(spec=>stParamInput(spec,stPath(defaults,spec.key))).join('');
}
function stCollectParams(){
  const out={};
  for(const el of document.querySelectorAll('#stParams [data-key]')){
    const key=el.dataset.key,type=el.dataset.type;
    if(type==='bool')stSetPath(out,key,el.checked);
    else if(type==='enum')stSetPath(out,key,el.value);
    else{
      const n=Number(el.value);
      if(!Number.isFinite(n))throw new Error('参数 '+key+' 需要数字');
      stSetPath(out,key,type==='int'?Math.round(n):n);
    }
  }
  return out;
}
function stSelect(id){
  ST.current=id;
  const strategy=ST.list.find(s=>s.id===id)||{};
  stRenderMenu();
  stRenderParams();
  const desc=stEl('strategyDesc');if(desc)desc.textContent=strategy.description||'';
  const meta=stEl('strategyMeta');
  if(meta)meta.innerHTML='<span class="panel-sub">'+(strategy.paramSpecs||[]).length+' 个可调参数 · 引擎 '+(strategy.id||'')+'</span>';
}
async function stLoad(){
  const menu=stEl('strategyMenu');
  stInitDates();
  // 策略页默认沿用财务页当前查询的标的，省一次重复输入；用户仍可随时改。
  const ticker=stEl('stTicker'),fromProfile=stEl('tickerInput');
  if(ticker&&!ticker.value&&fromProfile&&fromProfile.value)ticker.value=fromProfile.value;
  try{
    const d=await api('/invest/api/strategy/list');
    if(!d.ok)throw new Error(d.error||'策略列表加载失败');
    ST.list=d.strategies||[];
    if(!ST.list.length){if(menu)menu.innerHTML='<div class="menu-hint">没有可用策略</div>';return}
    stSelect(ST.current&&ST.list.some(s=>s.id===ST.current)?ST.current:ST.list[0].id);
  }catch(e){
    if(menu)menu.innerHTML='<div class="menu-hint">'+esc(e.message)+'</div>';
  }
}
function stInitDates(){
  const start=stEl('stStart'),end=stEl('stEnd');
  if(!start||!end)return;
  const today=new Date();
  if(!end.value)end.value=today.toISOString().slice(0,10);
  if(!start.value){
    const from=new Date(today);
    from.setFullYear(from.getFullYear()-3);
    start.value=from.toISOString().slice(0,10);
  }
}
// ---- 回测 / 动作偏差分析 两种模式共用同一块参数区 -------------------------
/** Switch the panel between the backtest form and the explain form. */
function stShowMode(mode){
  ST.mode=mode==='explain'?'explain':'backtest';
  const tabs=stEl('stModeTabs');
  if(tabs)for(const b of document.querySelectorAll('#stModeTabs .seg'))b.classList.toggle('active',b.dataset.mode===ST.mode);
  const explain=ST.mode==='explain';
  const title=stEl('stPanelTitle');if(title)title.textContent=explain?'诊断参数':'回测参数';
  // 诊断只看单个观察日，所以起止日期换成观察日；统计周期只服务回测的分周期报表。
  const fields=stEl('stExplainFields');if(fields)fields.hidden=!explain;
  const periodField=stEl('stPeriodField');if(periodField)periodField.hidden=explain;
  const startField=stEl('stStartField');if(startField)startField.hidden=explain;
  const endField=stEl('stEndField');if(endField)endField.hidden=explain;
  const dateField=stEl('stDateField');if(dateField)dateField.hidden=!explain;
  if(explain){const d=stEl('stDate');if(d&&!d.value){const e=stEl('stEnd');if(e&&e.value)d.value=e.value}}
  const runBtn=stEl('stRunBtn');if(runBtn)runBtn.hidden=explain;
  const forceBtn=stEl('stForceBtn');if(forceBtn)forceBtn.hidden=explain;
  const explainBtn=stEl('stExplainBtn');if(explainBtn)explainBtn.hidden=!explain;
  stStatus('');
  const box=stEl('stResult');
  if(box&&explain)box.innerHTML=ST.explain?stExplainPanels(ST.explain):'<div class="panel"><div class="panel-body"><div class="empty"><div class="big">🔍</div><h4>尚未诊断</h4><div class="hint">选好期望动作后点「运行诊断」：先按策略横向对照，再把每个策略在观察日当根的条件逐条摊开，说明为什么没做，以及要改哪个参数才能做到。</div></div></div></div>';
}
function stStatus(text,bad){
  const el=stEl('stStatus');
  if(!el)return;
  el.textContent=text||'';
  el.className='strategy-status'+(bad?' bad':'');
}
async function stRun(force){
  const ticker=(stEl('stTicker').value||'').trim();
  if(!ticker){stStatus('请输入股票代码',true);return}
  const start=stEl('stStart').value,end=stEl('stEnd').value;
  if(!start||!end){stStatus('请选择起止日期',true);return}
  const capital=stEl('stCapital').value;
  let params;
  try{params=stCollectParams()}catch(e){stStatus(e.message,true);return}
  const btn=stEl('stRunBtn');if(btn)btn.disabled=true;
  stStatus('⏳ 回测中…（首次需要从富途 OpenD 拉取日线）');
  const box=stEl('stResult');
  if(box)box.innerHTML='<div class="panel"><div class="panel-body"><div class="empty"><div class="big spin">⏳</div><h4>正在回放行情</h4><div class="hint">已存过相同参数的结果会直接复用，只有新参数才重新计算。</div></div></div></div>';
  try{
    const q='/invest/api/strategy/run?ticker='+encodeURIComponent(ticker)+
      '&start='+encodeURIComponent(start)+'&end='+encodeURIComponent(end)+
      '&capital='+encodeURIComponent(capital)+'&strategy='+encodeURIComponent(ST.current)+
      '&period='+encodeURIComponent(stEl('stPeriod').value)+
      '&params='+encodeURIComponent(JSON.stringify(params))+(force?'&force=1':'');
    const d=await api(q);
    if(!d.ok)throw new Error(d.error||'回测失败');
    ST.result=d;
    stRenderResult(d);
    stStatus((d.cached?'✅ 复用已有结果':'✅ 回测完成')+' · '+(d.bars||0)+' 根日线 · '+(d.klineCache==='hit'?'K线取自本地':'K线已刷新'));
  }catch(e){
    if(box)box.innerHTML='<div class="panel"><div class="panel-body">'+emptyBlock('⚠️','回测失败',esc(e.message))+'</div></div>';
    stStatus('❌ '+e.message,true);
  }finally{if(btn)btn.disabled=false}
}
function stMetricCards(metrics){
  const cells=ST_METRICS.map(([key,label,kind])=>{
    const value=metrics?metrics[key]:null;
    const cls=kind==='percent'&&value!=null?(Number(value)>=0?'up':'down'):'';
    const text=kind==='percent'&&value!=null?stPct(value):stFmt(value,kind);
    return '<div class="st-card"><span class="sc-label">'+esc(label)+'</span><span class="sc-value '+cls+'">'+esc(text)+'</span></div>';
  }).join('');
  return '<div class="st-cards">'+cells+'</div>';
}
function stPeriodTable(block){
  if(!block||!block.periods||!block.periods.length)return '<div class="panel-msg">没有可分组的区间数据</div>';
  const head='<tr><th>周期</th><th>起始</th><th>结束</th><th class="num">收益</th><th class="num">最大回撤</th><th class="num">风险暴露</th><th class="num">夏普</th><th class="num">交易笔数</th><th class="num">胜率</th><th class="num">期末权益</th></tr>';
  const rows=block.periods.map(p=>{
    const cls=Number(p.returnPct)>=0?'up':'down';
    return '<tr><td class="period">'+esc(p.period)+'</td><td>'+esc(p.startDate)+'</td><td>'+esc(p.endDate)+'</td>'+
      '<td class="num '+cls+'">'+esc(stPct(p.returnPct))+'</td><td class="num">'+esc(stFmt(p.maxDrawdownPct,'percent'))+'</td>'+
      '<td class="num">'+esc(stFmt(p.exposurePct,'percent'))+'</td><td class="num">'+esc(stFmt(p.sharpe,'num'))+'</td>'+
      '<td class="num">'+esc(stFmt(p.tradeCount,'int'))+'</td><td class="num">'+esc(stFmt(p.winRatePct,'percent'))+'</td>'+
      '<td class="num">'+esc(stFmt(p.endEquity,'money'))+'</td></tr>';
  }).join('');
  const totals=block.totals||{};
  const foot='<tr class="total"><td>合计</td><td colspan="2">'+esc(block.grain==='year'?'年度':block.grain==='half'?'半年':'季度')+' '+esc(String(totals.periodCount??block.periods.length))+' 段</td>'+
    '<td class="num">'+esc(stPct(totals.returnPct))+'</td><td colspan="4"></td><td class="num">'+esc(stFmt(totals.tradeCount,'int'))+'</td><td></td></tr>';
  return '<div class="table-wrap"><table class="st-table"><thead>'+head+'</thead><tbody>'+rows+foot+'</tbody></table></div>';
}
function stTradeTable(trades){
  const trips=(trades&&trades.roundTrips)||[];
  if(!trips.length)return '<div class="panel-msg">窗口内没有完整的开平仓</div>';
  const rows=trips.map((t,i)=>{
    const cls=Number(t.pnl)>=0?'up':'down';
    return '<tr><td class="num">'+(i+1)+'</td><td>'+esc(t.entryDate||'')+'</td><td>'+esc(t.exitDate||'')+'</td>'+
      '<td class="num">'+esc(stFmt(t.days,'int'))+'</td><td class="num">'+esc(stFmt(t.units,'int'))+'</td>'+
      '<td class="num '+cls+'">'+esc(stPct(t.returnPct))+'</td><td class="num '+cls+'">'+esc(stFmt(t.pnl,'money'))+'</td>'+
      '<td>'+esc(t.reason||'')+'</td></tr>';
  }).join('');
  return '<div class="table-wrap"><table class="st-table"><thead><tr><th class="num">#</th><th>开仓</th><th>平仓</th><th class="num">持有(日)</th><th class="num">单位</th><th class="num">收益</th><th class="num">盈亏</th><th>离场原因</th></tr></thead><tbody>'+rows+'</tbody></table></div>';
}
function stRenderResult(payload){
  const box=stEl('stResult');if(!box)return;
  const run=(payload&&payload.run)||{};
  const metrics=run.metrics||{};
  const warnList=run.warnings||[];
  let html='';
  html+='<div class="panel"><div class="panel-head"><h3>回测结果<span class="panel-sub">'+esc(run.ticker||'')+' · '+esc(run.strategy||'')+' · '+esc(run.startDate||'')+' → '+esc(run.endDate||'')+'</span></h3><span class="spacer"></span><span class="panel-ctrl"><span class="panel-sub">运行 '+esc(run.runId||'')+'</span></span></div><div class="panel-body">';
  html+=stMetricCards(metrics);
  if(warnList.length)html+='<div class="warnings show">⚠️ '+warnList.map(esc).join('<br>⚠️ ')+'</div>';
  html+='</div></div>';
  html+='<div class="panel"><div class="panel-head"><h3>分周期表现<span class="panel-sub">收益按上一周期末权益计算，回撤只统计区间内部</span></h3></div><div class="panel-body">';
  html+=stPeriodTable(payload.periods);
  html+='</div></div>';
  html+='<div class="panel"><div class="panel-head"><h3>交易明细<span class="panel-sub">逐笔开平仓，按开仓日期排序</span></h3></div><div class="panel-body">';
  html+=stTradeTable(run.trades);
  html+='</div></div>';
  box.innerHTML=html;
}
// ---- 动作偏差分析视图 ------------------------------------------------------
/** 一句结论：在观察日是否满足期望动作，以及通过的条件数。 */
function stExplainVerdict(v,p) {
  if(!v)return '';
  const ref=(p&&p.window&&p.window.refDate)||'';
  const detail='观察日 '+esc(ref)+' · 目标策略通过 '+esc(String(v.passed??0))+'/'+esc(String(v.total??0))+' 个条件'+(p&&p.strategy?' · '+esc(p.strategy.name):'');
  return '<div class="explain-verdict '+(v.satisfied?'ok':'bad')+'"><div><strong>'+(v.satisfied?'✅ ':'❌ ')+esc(v.summary||'')+'</strong><div class="panel-sub">'+detail+'</div></div></div>';
}
/** Stage 1: every strategy on the same bar, same expected action. */
function stExplainStrategyTable(rows) {
  const list=rows||[];
  if(!list.length)return '<div class="panel-msg">没有可用策略</div>';
  const head='<tr><th>策略</th><th>结论</th><th class="num">通过条件</th><th>未满足的关键条件</th><th>当前持仓</th></tr>';
  const body=list.map(r=>{
    const name=r.target?'<strong>'+esc(r.name)+'</strong> <span class="panel-sub">目标</span>':esc(r.name);
    if(r.error)return '<tr><td>'+name+'</td><td colspan="4" class="panel-msg">计算失败：'+esc(r.error)+'</td></tr>';
    const missed=(r.conditions||[]).filter(c=>c.satisfied!==true).map(c=>esc(c.label)).join('、')||'—';
    return '<tr class="'+(r.satisfied?'hit':'miss')+'"><td>'+name+'</td><td>'+(r.satisfied?'✅ 满足':'❌ 未满足')+'</td>'+
      '<td class="num">'+esc(String(r.passed??0))+'/'+esc(String(r.total??0))+'</td><td>'+missed+'</td>'+
      '<td>'+(r.holding?'持仓':'空仓')+'</td></tr>';
  }).join('');
  return '<div class="table-wrap"><table class="st-table"><thead>'+head+'</thead><tbody>'+body+'</tbody></table></div>';
}
/** 指标快照：一行，便于在条件表上方先看当前值。 */
function stExplainSnapshot(rows) {
  const list=rows||[];
  if(!list.length)return '';
  return '<div class="panel-sub" style="margin-bottom:8px">指标：'+list.map(r=>esc(r.label)+' '+esc(r.value)+(r.note?'（'+esc(r.note)+'）':'')).join(' · ')+'</div>';
}
/** Stage 2: every strategy's key indicators vs the thresholds it demands. */
function stExplainConditions(payload) {
  const list=(payload&&payload.strategies)||[];
  const blocks=list.filter(r=>!r.error).map(r=>{
    const rows=(r.conditions||[]).map(c=>
      '<tr class="'+(c.satisfied===true?'hit':c.satisfied===false?'miss':'')+'"><td>'+esc(c.label)+'</td><td>'+esc(c.required||'—')+'</td>'+
      '<td>'+esc(c.actual||'—')+'</td><td>'+(c.satisfied===true?'✅':c.satisfied===false?'❌':'—')+'</td>'+
      '<td class="num">'+esc(c.gap==null?'—':String(c.gap))+'</td><td>'+esc((c.params&&c.params.length)?c.params.join(' / '):'—')+'</td></tr>').join('');
    const title=(r.target?'<strong>'+esc(r.name)+'</strong> <span class="panel-sub">目标</span>':esc(r.name))+' · '+(r.satisfied?'✅ 满足':'❌ 未满足')+'（'+esc(String(r.passed??0))+'/'+esc(String(r.total??0))+'）';
    return '<div class="explain-block"><h4>'+title+'</h4>'+stExplainSnapshot(r.indicators)+
      '<div class="table-wrap"><table class="st-table"><thead><tr><th>条件</th><th>阈值要求</th><th>当日实际</th><th>结果</th><th class="num">差距</th><th>可调参数</th></tr></thead><tbody>'+(rows||'<tr><td colspan="6" class="panel-msg">该策略在观察日没有可评估的条件</td></tr>')+'</tbody></table></div></div>';
  }).join('');
  return blocks||'<div class="panel-msg">没有可评估的策略</div>';
}
/** Reasons per failing strategy, plus the notes attached to the target one. */
function stExplainReasons(payload) {
  const failing=((payload&&payload.strategies)||[]).filter(r=>!r.error&&!r.satisfied);
  let html='';
  if(failing.length){
    html+='<div class="panel-head"><h3>未执行该动作的原因</h3><span class="panel-sub">逐策略列出未满足的条件</span></div><div class="panel-body">';
    html+=failing.map(r=>'<h4>'+esc(r.name)+'</h4><ul class="explain-reasons">'+((r.reasons||[]).map(x=>'<li>'+esc(x)+'</li>').join('')||'<li>—</li>')+'</ul>').join('');
    const notes=(payload.notes||[]);
    if(notes.length)html+='<div class="explain-notes">'+notes.map(n=>'<div>💡 '+esc(n)+'</div>').join('')+'</div>';
    html+='</div>';
  }else if((payload.notes||[]).length){
    html+='<div class="panel-body"><div class="explain-notes">'+payload.notes.map(n=>'<div>💡 '+esc(n)+'</div>').join('')+'</div></div>';
  }
  return html;
}
/** What to change, per strategy, so that strategy would act as expected. */
function stExplainSuggestions(payload) {
  const list=((payload&&payload.strategies)||[]).filter(r=>!r.error&&!r.satisfied&&(r.suggestions||[]).length);
  if(!list.length)return payload&&payload.verdict&&payload.verdict.satisfied?'':'';
  const blocks=list.map(r=>{
    const rows=(r.suggestions||[]).map(s=>{
      const cur=s.current===false?'关闭':s.current===true?'开启':(s.current==null?'—':s.current);
      const sug=s.suggested===false?'关闭':s.suggested===true?'开启':s.suggested;
      return '<tr><td><code>'+esc(s.param)+'</code></td><td>'+esc(s.label)+'</td><td>'+esc(String(cur))+'</td><td><strong>'+esc(String(sug))+'</strong></td>'+
        '<td>'+esc(s.condition)+'</td><td><code>'+esc(s.path)+'</code></td></tr>';
    }).join('');
    return '<h4>'+esc(r.name)+'</h4><div class="table-wrap"><table class="st-table"><thead><tr><th>参数</th><th>参数名</th><th>当前值</th><th>建议值</th><th>对应条件</th><th>配置位置</th></tr></thead><tbody>'+rows+'</tbody></table></div>';
  }).join('');
  return '<div class="panel-head"><h3>若要实现该动作，需要修改的配置</h3><span class="panel-sub">按观察日数据反推的临界值，改完请重跑回测确认整体绩效没有变差</span></div>'+
    '<div class="panel-body">'+blocks+'</div>';
}
/** Compose the whole explain view as stacked panels. */
function stExplainPanels(payload) {
  if(!payload)return '';
  const w=payload.window||{},a=payload.action||{};
  let html='';
  html+='<div class="panel"><div class="panel-head"><h3>'+esc(a.label||'期望动作')+' 偏差分析<span class="panel-sub">'+esc(payload.ticker||'')+' · '+esc(w.refDate||'')+
    ' · 回看 '+esc(String(w.lookbackYears??'—'))+' 年（'+esc(String(w.barCount??0))+' 根日线） · 只用观察日之前的K线</span></h3></div><div class="panel-body">';
  html+=stExplainVerdict(payload.verdict,payload);
  html+='</div></div>';
  html+='<div class="panel"><div class="panel-head"><h3>一、策略横向对照<span class="panel-sub">同一观察日、同一期望动作下各策略是否满足</span></h3></div><div class="panel-body">'+stExplainStrategyTable(payload.strategies)+'</div></div>';
  html+='<div class="panel"><div class="panel-head"><h3>二、关键指标与阈值对照<span class="panel-sub">'+esc(w.refDate||'')+' 收盘：指标当前值 vs 规则要求的阈值</span></h3></div><div class="panel-body">'+stExplainConditions(payload)+'</div></div>';
  const reasons=stExplainReasons(payload);
  if(reasons)html+='<div class="panel">'+reasons+'</div>';
  const sug=stExplainSuggestions(payload);
  if(sug)html+='<div class="panel">'+sug+'</div>';
  const warn=(payload.warnings||[]);
  if(warn.length)html+='<div class="warnings show">⚠️ '+warn.map(esc).join('<br>⚠️ ')+'</div>';
  return html;
}
async function stExplain(){
  const ticker=(stEl('stTicker').value||'').trim();
  if(!ticker){stStatus('请输入股票代码',true);return}
  const date=stEl('stDate').value;
  if(!date){stStatus('请选择观察日',true);return}
  const action=stEl('stAction').value||'buy';
  const lookback=stEl('stLookback').value||'2';
  const capital=stEl('stCapital').value;
  let params;
  try{params=stCollectParams()}catch(e){stStatus(e.message,true);return}
  const btn=stEl('stExplainBtn');if(btn)btn.disabled=true;
  stStatus('⏳ 诊断中…（首次需要从富途 OpenD 拉取日线）');
  const box=stEl('stResult');
  if(box)box.innerHTML='<div class="panel"><div class="panel-body"><div class="empty"><div class="big spin">🔍</div><h4>正在重放行情</h4><div class="hint">在观察日之前若干年日线上重放各策略，再把当根的关键指标与阈值逐条核对。</div></div></div></div>';
  try{
    const q='/invest/api/strategy/explain?ticker='+encodeURIComponent(ticker)+
      '&date='+encodeURIComponent(date)+
      '&action='+encodeURIComponent(action)+'&strategy='+encodeURIComponent(ST.current)+
      '&params='+encodeURIComponent(JSON.stringify(params))+
      '&capital='+encodeURIComponent(capital)+(lookback?'&lookbackYears='+encodeURIComponent(lookback):'');
    const d=await api(q);
    if(!d.ok)throw new Error(d.error||'诊断失败');
    ST.explain=d;
    if(box)box.innerHTML=stExplainPanels(d);
    stStatus((d.verdict&&d.verdict.satisfied?'✅ 期望动作已满足':'❌ 期望动作未满足')+
      ' · 观察日 '+((d.window&&d.window.refDate)||'')+' · 通过 '+(d.verdict&&d.verdict.passed||0)+'/'+(d.verdict&&d.verdict.total||0)+' 个条件');
  }catch(e){
    if(box)box.innerHTML='<div class="panel"><div class="panel-body">'+emptyBlock('⚠️','诊断失败',esc(e.message))+'</div></div>';
    stStatus('❌ '+e.message,true);
  }finally{if(btn)btn.disabled=false}
}
/** Re-slice the stored run when only the granularity changed. */
async function stChangePeriod(){
  if(!ST.result||!ST.result.run)return;
  const run=ST.result.run;
  try{
    const d=await api('/invest/api/strategy/periods?runId='+encodeURIComponent(run.runId)+
      '&period='+encodeURIComponent(stEl('stPeriod').value));
    if(!d.ok)throw new Error(d.error||'分周期数据加载失败');
    ST.result.periods=d.periods;
    const panels=document.querySelectorAll('#stResult .panel');
    if(panels.length>=2)panels[1].querySelector('.panel-body').innerHTML=stPeriodTable(d.periods);
  }catch(e){stStatus('❌ '+e.message,true)}
}
document.addEventListener('click',e=>{
  const t=e.target.closest('#mainTabs .tab');
  if(t){stShowTab(t.dataset.tab);return}
  const m=e.target.closest('#strategyMenu [data-strategy]');
  if(m){stSelect(m.dataset.strategy);return}
  const mode=e.target.closest('#stModeTabs .seg');
  if(mode){stShowMode(mode.dataset.mode);return}
  if(e.target.closest('#stRunBtn')){stRun(false);return}
  if(e.target.closest('#stForceBtn')){stRun(true);return}
  if(e.target.closest('#stExplainBtn')){stExplain();return}
  if(e.target.closest('#stResetBtn')){stRenderParams();return}
});
document.addEventListener('change',e=>{
  if(e.target&&e.target.id==='stPeriod')stChangePeriod();
});
`
