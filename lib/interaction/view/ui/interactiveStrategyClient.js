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
const ST={list:[],current:null,params:{},run:null,result:null};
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
  const fin=stEl('tab-finance'),stg=stEl('tab-strategy');
  if(fin)fin.hidden=name!=='finance';
  if(stg)stg.hidden=name!=='strategy';
  // 财务查询控件（代码 / 季度数）由样式表按 body[data-tab] 收起，这里只切标记。
  document.body.dataset.tab=name;
  if(name==='strategy'&&!ST.list.length)stLoad();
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
  if(e.target.closest('#stRunBtn')){stRun(false);return}
  if(e.target.closest('#stForceBtn')){stRun(true);return}
  if(e.target.closest('#stResetBtn')){stRenderParams();return}
});
document.addEventListener('change',e=>{
  if(e.target&&e.target.id==='stPeriod')stChangePeriod();
});
`
