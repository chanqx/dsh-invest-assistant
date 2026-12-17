/**
 * Client script for the stock-screen tab.
 *
 * Appended into PAGE_SCRIPT (same scope), reusing `api`, `esc`, `$` and
 * `emptyBlock` from interactiveClient.js. It owns the filter builder, the
 * factor catalog picker and the result table; tab switching is handled by
 * interactiveStrategyClient.js.
 * @module lib/interaction/view/ui/interactiveStockScreenClient
 */

export const STOCK_SCREEN_SCRIPT = `
// ---- 条件选股 tab -----------------------------------------------------------
const SS={catalog:null,loaded:false,rows:0,seq:0};
// Types the DSL supports with a numeric lower/upper range. Others need special
// parameters and are intentionally excluded from this simple builder.
const SS_TYPES=[
  ['simple','简单属性（行情/市值/PE…）'],
  ['financial','财务指标（ROE/营收…）'],
  ['cumulative','区间累计数'],
  ['featured','特色指标'],
  ['broker','券商持股（港股）'],
  ['option','期权指标'],
  ['klineShape','K 线形态']
];
const SS_RANGES={simple:['SimpleProperty'],financial:['FinancialProperty'],cumulative:['CumulativeProperty'],featured:['FeaturedProperty'],broker:['BrokerProperty'],option:['OptionProperty'],klineShape:['KlineShapeProperty']};
function ssEl(id){return document.getElementById(id)}
function ssStatus(msg,bad){const el=ssEl('ssStatus');if(!el)return;el.textContent=msg||'';el.classList.toggle('bad',!!bad)}
function ssFactorOptions(type){
  if(!SS.catalog||!SS.catalog.categories)return '';
  const prefix=(SS_RANGES[type]||[])[0];
  if(!prefix)return '';
  // The DSL expects dotted names (e.g. simple.MARKET_CAP, financial.ROE); emit
  // that as the option value and keep the human-friendly comment in the label.
  const fieldType=prefix.replace(/Property$/,'').replace(/^./,c=>c.toLowerCase());
  const list=SS.catalog.categories[prefix]||[];
  if(!list.length)return '';
  return '<optgroup label="'+esc(prefix)+'">'+list.map(e=>{
    const label=(e.name||'')+(e.comment?' · '+e.comment:'');
    const value=fieldType+'.'+(e.name||'');
    return '<option value="'+esc(value)+'">'+esc(label)+'</option>'
  }).join('')+'</optgroup>'
}
function ssAddRow(preset){
  const box=ssEl('ssFilterRows');if(!box)return;
  const i=SS.seq+=1;
  const row=document.createElement('div');row.className='ss-filter-row';row.dataset.row=String(i);
  const type=(preset&&preset.type)||'simple';
  const field=(preset&&preset.property)||'';
  row.innerHTML=
    '<select class="ss-type" aria-label="条件类型">'+SS_TYPES.map(t=>'<option value="'+t[0]+'"'+(t[0]===type?' selected':'')+'>'+t[1]+'</option>').join('')+'</select>'+
    '<select class="ss-field" aria-label="因子"><option value="">加载因子目录…</option></select>'+
    '<input class="ss-lower" type="number" step="any" placeholder="下限（可空）" aria-label="下限">'+
    '<input class="ss-upper" type="number" step="any" placeholder="上限（可空）" aria-label="上限">'+
    '<label class="ss-inc"><input type="checkbox" class="ss-lower-inc" checked>含下限</label>'+
    '<label class="ss-inc"><input type="checkbox" class="ss-upper-inc" checked>含上限</label>'+
    '<label class="ss-term" hidden>报告期<select class="ss-term-select"><option value="ANNUAL">ANNUAL</option><option value="LATEST">LATEST</option><option value="Q1">Q1</option><option value="H1">H1</option><option value="Q3">Q3</option></select></label>'+
    '<button class="btn ss-del" title="删除条件">✕</button>';
  box.appendChild(row);
  ssRefreshRowFields(row,type);
  if(field){
    const sel=row.querySelector('.ss-field');
    sel.innerHTML='<option value="'+esc(field)+'">'+esc(field)+'</option>'+ssFactorOptions(type);
    sel.value=field
  }
  if(preset){
    if(preset.lower!=null)row.querySelector('.ss-lower').value=preset.lower;
    if(preset.upper!=null)row.querySelector('.ss-upper').value=preset.upper;
    if(preset.lowerIncluded===false)row.querySelector('.ss-lower-inc').checked=false;
    if(preset.upperIncluded===false)row.querySelector('.ss-upper-inc').checked=false;
    if(preset.term)row.querySelector('.ss-term-select').value=preset.term
  }
  SS.rows+=1;
  return row
}
function ssRefreshRowFields(row,type){
  const sel=row.querySelector('.ss-field');
  const opts=ssFactorOptions(type);
  sel.innerHTML=opts||'<option value="">（因子目录未加载）</option>';
  row.querySelector('.ss-term').hidden=type!=='financial'
}
async function ssLoadCatalog(){
  if(SS.loaded)return;
  ssStatus('加载因子目录…');
  try{
    const d=await api('/invest/api/stock-screen/fields');
    if(!d.ok)throw new Error(d.error||'因子目录加载失败');
    SS.catalog=d;SS.loaded=true;
    for(const row of document.querySelectorAll('#ssFilterRows .ss-filter-row')){
      const keep=row.querySelector('.ss-field').value;
      const type=row.querySelector('.ss-type').value;
      ssRefreshRowFields(row,type);
      if(keep)row.querySelector('.ss-field').value=keep
    }
    ssStatus('因子目录已加载：'+d.total+' 项');
  }catch(e){ssStatus('❌ '+e.message,true)}
}
function ssCollectFilters(){
  const out=[];
  for(const row of document.querySelectorAll('#ssFilterRows .ss-filter-row')){
    const type=row.querySelector('.ss-type').value;
    const property=row.querySelector('.ss-field').value;
    const lowerText=row.querySelector('.ss-lower').value.trim();
    const upperText=row.querySelector('.ss-upper').value.trim();
    if(!property&&!lowerText&&!upperText)continue;
    if(!property)throw new Error('每条条件都需要选择因子');
    if(!lowerText&&!upperText)throw new Error('条件 '+property+' 至少填写一个阈值');
    const f={type,property};
    if(lowerText!=='')f.lower=Number(lowerText);
    if(upperText!=='')f.upper=Number(upperText);
    f.lowerIncluded=row.querySelector('.ss-lower-inc').checked;
    f.upperIncluded=row.querySelector('.ss-upper-inc').checked;
    if(type==='financial')f.term=row.querySelector('.ss-term-select').value;
    out.push(f)
  }
  if(!out.length)throw new Error('请至少添加一条筛选条件');
  return out
}
const SS_LABELS={
  'basic.CODE':'股票代码','basic.NAME':'名字','basic.INDUSTRY':'行业',
  'simple.PRICE':'价格','simple.MARKET_CAP':'市值','simple.PE_TTM':'PE','simple.PB':'市净率',
  'financial.ROE':'ROE','cumulative.TURNOVER_RATIO':'换手率'
};
function ssKeyLabel(key){
  if(SS_LABELS[key])return SS_LABELS[key];
  const parts=String(key).split('.');
  if(parts.length<2)return key;
  const type=parts[0],part=parts.slice(1).join('.');
  if(SS.catalog&&SS.catalog.categories){
    const cls=(SS_RANGES[type]||[])[0]||(type==='basic'?'BasicProperty':null);
    const list=cls?(SS.catalog.categories[cls]||[]):[];
    const hit=list.find(e=>String(e.value)===part)||list.find(e=>e.name===part);
    if(hit){
      const known=SS_LABELS[type+'.'+hit.name];
      if(known)return known;
      const comment=String(hit.comment||'').split('(')[0].split('（')[0].trim();
      return comment||hit.name||part
    }
  }
  return part
}
function ssValue(v,key){
  if(v==null)return '—';
  let value=v;
  if(typeof v==='object'&&!Array.isArray(v)){
    if(v.missing||v.value==null)return '—';
    value=v.value
  }
  if(value==null)return '—';
  if(Array.isArray(value))return value.join(',');
  const num=Number(value);
  if(!Number.isFinite(num))return String(value);
  // Display units: market cap in 亿 (元/1e8), PE to 2 decimals, ROE as percent.
  const k=String(key||'');
  if(/MARKET_CAP/.test(k))return (num/1e8).toFixed(2)+'亿';
  if(/\.PE(?:_|$)/.test(k))return num.toFixed(2);
  if(/\.ROE(?:_|$)/.test(k))return (num*100).toFixed(2)+'%';
  return String(Number(num.toFixed(4)))
}
function ssRender(d){
  const box=ssEl('ssResult');if(!box)return;
  const items=Array.isArray(d.items)?d.items:[];
  const summary=ssEl('ssSummary');
  if(summary)summary.textContent=d.runId?('返回 '+d.count+' / 总计 '+d.allCount+' · '+d.runId):'';
  if(!items.length){
    box.innerHTML=typeof emptyBlock==='function'
      ? emptyBlock('🔎','未找到符合条件的标的','调整阈值或市场后再试；检查提示信息中的警告。')
      : '<div class="empty"><div class="big">🔎</div><h4>未找到符合条件的标的</h4><div class="hint">调整阈值或市场后再试。</div></div>';
    return
  }
  const keys=[];
  for(const item of items)for(const k of Object.keys(item.values||{})){
    if(k==='basic.CODE'||k==='basic.NAME')continue;
    if(!keys.includes(k))keys.push(k)
  }
  const cols=keys.map(k=>({key:k,label:ssKeyLabel(k)}));
  const preferred=['市值','PE','ROE'];
  cols.sort((a,b)=>{
    const ia=preferred.indexOf(a.label),ib=preferred.indexOf(b.label);
    return (ia<0?99:ia)-(ib<0?99:ib)
  });
  const head=['股票代码','名字',...cols.map(c=>c.label)];
  let html='<div class="table-wrap"><table class="st-table"><thead><tr>'+head.map(h=>'<th>'+esc(h)+'</th>').join('')+'</tr></thead><tbody>';
  for(const item of items){
    html+='<tr><td>'+esc(item.ticker||item.prefixedCode||item.code||'—')+'</td><td>'+esc(item.name||'—')+'</td>'+
      cols.map(c=>'<td>'+esc(ssValue(item.values?.[c.key],c.key))+'</td>').join('')+'</tr>'
  }
  html+='</tbody></table></div>';
  if(d.warnings&&d.warnings.length)html+='<div class="build-tip">提示：'+d.warnings.map(w=>esc(w)).join('；')+'</div>';
  if(d.markdown)html+='<details class="ss-md"><summary>查看 Markdown 原文</summary><pre>'+esc(d.markdown)+'</pre></details>';
  box.innerHTML=html
}
async function ssRun(){
  ssStatus('查询中…');
  try{
    const filters=ssCollectFilters();
    const market=ssEl('ssMarket').value;
    const retrieveText=ssEl('ssRetrieve').value.trim();
    const sortField=ssEl('ssSortField').value.trim();
    const pageCount=Number(ssEl('ssPageCount').value)||50;
    const params=new URLSearchParams();
    params.set('market',market);
    params.set('filters',JSON.stringify(filters));
    params.set('pageCount',String(pageCount));
    if(retrieveText)params.set('retrieve',JSON.stringify(retrieveText.split(',').map(s=>s.trim()).filter(Boolean)));
    if(sortField)params.set('sort',JSON.stringify([{field:sortField,direction:ssEl('ssSortDirection').value}]));
    ssStatus('查询中…');
    const d=await api('/invest/api/stock-screen/run?'+params.toString());
    if(!d.ok)throw new Error(d.error || (d.status==='needs_input'?'筛选条件不明确，请补充阈值':'筛选失败'));
    ssRender(d);
    ssStatus('✅ 完成：'+d.count+' 条');
  }catch(e){ssStatus('❌ '+e.message,true)}
}
function ssDemo(){
  const box=ssEl('ssFilterRows');if(!box)return;
  box.innerHTML='';SS.seq=0;SS.rows=0;
  ssEl('ssMarket').value='HK';
  ssEl('ssRetrieve').value='simple.MARKET_CAP,simple.PE_TTM,financial.ROE';
  ssEl('ssSortField').value='simple.MARKET_CAP';
  ssEl('ssSortDirection').value='DESC';
  ssEl('ssPageCount').value='50';
  ssAddRow({type:'simple',property:'simple.MARKET_CAP',lower:10000000000});
  ssAddRow({type:'simple',property:'simple.PE_TTM',upper:15,lowerIncluded:false,upperIncluded:false});
  ssAddRow({type:'financial',property:'financial.ROE',lower:0.15,term:'ANNUAL'});
  ssStatus('已填入示例：港股 · 市值 ≥ 100 亿 · 0 < PE < 15 · ROE ≥ 15%')
}
function ssReset(){
  const box=ssEl('ssFilterRows');if(!box)return;
  box.innerHTML='';SS.seq=0;SS.rows=0;
  ssEl('ssMarket').value='HK';ssEl('ssRetrieve').value='';
  ssEl('ssSortField').value='';ssEl('ssPageCount').value='50';
  ssEl('ssResult').innerHTML='<div class="empty"><div class="big">🔎</div><h4>尚未运行筛选</h4><div class="hint">设置条件后点击「运行筛选」。</div></div>';
  const summary=ssEl('ssSummary');if(summary)summary.textContent='';
  ssStatus('')
}
document.addEventListener('click',e=>{
  if(e.target.closest('#ssAddBtn')){ssAddRow();return}
  if(e.target.closest('#ssDemoBtn')){ssDemo();return}
  if(e.target.closest('#ssResetBtn')){ssReset();return}
  if(e.target.closest('#ssRunBtn')){ssRun();return}
  const del=e.target.closest('.ss-del');
  if(del){const row=del.closest('.ss-filter-row');if(row)row.remove();return}
});
document.addEventListener('change',e=>{
  if(e.target.classList&&e.target.classList.contains('ss-type')){
    ssRefreshRowFields(e.target.closest('.ss-filter-row'),e.target.value)
  }
});
`
