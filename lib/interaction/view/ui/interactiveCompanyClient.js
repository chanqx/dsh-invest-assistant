/**
 * Client-side company-list tab: reads company cards, renders them and wires
 * detail navigation and server-mediated report-target opening. This is
 * appended to the shared PAGE_SCRIPT scope and reuses its api/esc helpers.
 * @module lib/interaction/view/ui/interactiveCompanyClient
 */
export const COMPANY_SCRIPT = `
const CO={data:null,loaded:false,loading:false,scope:'favorite'};
function coEl(id){if(typeof document.getElementById==='function')return document.getElementById(id);return document.querySelector?document.querySelector('#'+id):null}
function coPrice(value,currency){
  if(value==null||value==='')return '—';
  const n=Number(value);if(!Number.isFinite(n))return '—';
  return n.toFixed(2)+(currency?' '+esc(currency):'');
}
function coShares(value){
  if(value==null||value==='')return '—';
  const n=Number(value);if(!Number.isFinite(n)||n<=0)return '—';
  if(n>=1e8)return (n/1e8).toFixed(2)+'亿股';
  if(n>=1e4)return (n/1e4).toFixed(2)+'万股';
  return n.toLocaleString('zh-CN')+'股';
}
function coMoney(value,currency){
  if(value==null||value==='')return '—';
  const n=Number(value);if(!Number.isFinite(n)||n<=0)return '—';
  let text;
  if(n>=1e12)text=(n/1e12).toFixed(2)+'万亿';
  else if(n>=1e8)text=(n/1e8).toFixed(2)+'亿';
  else if(n>=1e4)text=(n/1e4).toFixed(2)+'万';
  else text=n.toLocaleString('zh-CN',{maximumFractionDigits:2});
  return text+(currency?' '+esc(currency):'');
}
function coRatio(value){if(value==null||value==='')return '—';const n=Number(value);return Number.isFinite(n)?n.toFixed(2):'—'}
function coSource(value){return value==='futu'?'富途行情':(value||'无行情来源')}
function coCard(c){
  const dirs=c.directories||{};
  const specs=[['filings','财报文件'],['diagnosis','诊断报告'],['earnings','电话纪要']];
  const buttons=specs.map(function(spec){
    const kind=spec[0],label=spec[1],d=dirs[kind]||{};
    const exists=d.exists===true;
    const title=exists?(kind==='earnings'?'打开该公司最新一期电话纪要文件':'打开该公司的'+label+'目录'):(kind==='earnings'?'文件不存在':'目录不存在')+(d.path?'：'+d.path:'');
    return '<button type="button" class="co-btn" data-co-reveal="'+esc(kind)+'" data-ticker="'+esc(c.ticker)+'"'+(exists?'':' disabled')+' title="'+esc(title)+'">'+label+'</button>'
  }).join('');
  const warnings=(c.warnings||[]).length?'<div class="co-card-warnings">'+c.warnings.map(function(w){return '⚠ '+esc(w)}).join('<br>')+'</div>':'';
  const market=[c.market||'—',c.currency||''].filter(Boolean).join(' · ');
  const favOn=c.favorite===true;
  const favBtn='<button type="button" class="co-btn co-fav'+(favOn?' is-on':'')+'" data-co-fav="'+esc(c.ticker)+'" data-co-fav-on="'+(favOn?'0':'1')+'" title="'+(favOn?'取消收藏':'收藏该公司')+'">'+(favOn?'★ 已收藏':'☆ 收藏')+'</button>';
  return '<article class="co-card">'+
    '<div class="co-card-top"><div><div class="co-name">'+esc(c.name||c.ticker)+'</div><div class="co-id">'+esc(c.ticker)+' · '+esc(market)+'</div></div><span class="co-market">'+esc(c.market||'—')+'</span></div>'+
    '<div class="co-price">'+coPrice(c.price,c.currency)+'</div>'+
    '<div class="co-quote">当前股价 · 行情时间 '+esc(c.quoteAt||'—')+'</div>'+
    '<div class="co-metrics">'+
      '<div class="co-metric"><div class="co-metric-label">股本</div><div class="co-metric-value">'+coShares(c.shares)+'</div><div class="co-metric-basis">'+esc(c.sharesBasis||'—')+'</div></div>'+
      '<div class="co-metric"><div class="co-metric-label">市值</div><div class="co-metric-value">'+coMoney(c.marketCap,c.currency)+'</div><div class="co-metric-basis">'+esc(c.marketCapBasis||'—')+'</div></div>'+
      '<div class="co-metric"><div class="co-metric-label">PE</div><div class="co-metric-value">'+coRatio(c.pe)+'</div><div class="co-metric-basis">'+esc(c.peBasis||'—')+'</div></div>'+
      '<div class="co-metric"><div class="co-metric-label">ROE</div><div class="co-metric-value">'+(c.roe==null?'—':coRatio(c.roe)+'%')+'</div><div class="co-metric-basis">'+(c.roe==null?'—':'TTM')+'</div></div>'+
    '</div>'+warnings+
    '<div class="co-foot"><span>行情来源：'+esc(coSource(c.quoteSource))+'</span><span>'+esc(c.currency||'—')+'</span></div>'+
    '<div class="co-btns">'+favBtn+'<button type="button" class="co-btn co-btn-primary" data-co-detail="'+esc(c.ticker)+'">公司详情</button>'+buttons+'</div>'+
  '</article>';
}
function coRender(d){
  const grid=coEl('coGrid'),warningsBox=coEl('coWarnings'),status=coEl('coStatus');
  if(!grid)return;
  const warnings=Array.isArray(d.warnings)?d.warnings:[];
  if(warningsBox){warningsBox.hidden=!warnings.length;warningsBox.innerHTML=warnings.map(function(w){return '⚠ '+esc(w)}).join('<br>')}
  const companies=Array.isArray(d.companies)?d.companies:[];
  const empty=CO.scope==='favorite'?'<div class="co-empty"><h4>还没有收藏公司</h4><p>切换到「全部」标签，点击卡片上的 ☆ 收藏即可加入这里。</p></div>':'<div class="co-empty"><h4>暂无公司</h4><p>fin_company 中没有公司记录。先采集或构建公司数据，再点击「刷新」。</p></div>';
  grid.innerHTML=companies.length?companies.map(coCard).join(''):empty;
  const total=Number(d.total??companies.length),fav=Number(d.favoriteCount??companies.length);
  if(status)status.textContent=(CO.scope==='favorite'?'收藏 '+companies.length+' 家 · 全部 '+total+' 家':'共 '+total+' 家公司 · 已收藏 '+fav+' 家')+(d.stale?' · 当前显示上次成功数据':'');
}
function coMsg(text,bad){const el=coEl('coStatus');if(el){el.textContent=text;el.classList.toggle('bad',!!bad)}}
async function coLoad(refresh){
  if(CO.loading)return;
  if(offline()){
    const grid=coEl('coGrid');
    if(grid)grid.innerHTML='<div class="co-empty"><h4>离线档案不加载公司列表</h4><p>公司列表需要读取本地服务和实时行情，请通过 invest HTTP 服务打开页面。</p></div>';
    coMsg('离线档案：只读内置公司档案');
    return;
  }
  const btn=coEl('coRefreshBtn');CO.loading=true;if(btn)btn.disabled=true;
  coMsg(refresh?'刷新中…':'加载中…');
  if(!CO.data){const grid=coEl('coGrid');if(grid)grid.innerHTML='<div class="co-empty"><h4>正在加载公司列表…</h4><p>读取本地 fin_company 并补充行情数据。</p></div>'}
  try{
    const d=await api('/invest/api/companies?scope='+CO.scope+(refresh?'&refresh=1':''));
    if(!d.ok)throw new Error(d.error||'公司列表加载失败');
    CO.data=d;CO.loaded=true;coRender(d);
  }catch(e){
    if(!CO.data){const grid=coEl('coGrid');if(grid)grid.innerHTML='<div class="co-empty"><h4>加载失败</h4><p>'+esc(e.message)+'</p></div>'}
    coMsg('❌ '+e.message,true);
  }finally{CO.loading=false;if(btn)btn.disabled=false}
}
function coDetail(ticker){
  const input=coEl('tickerInput');if(input)input.value=ticker;
  if(typeof stShowTab==='function')stShowTab('finance');
  if(typeof query==='function')query();
}
async function coToggleFavorite(ticker,favorite,btn){
  const old=btn?btn.textContent:'';
  if(btn)btn.disabled=true;
  try{
    const r=await fetch(BASE+'/invest/api/company/favorite',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ticker:ticker,favorite:favorite})});
    const ct=r.headers.get('content-type')||'';
    const d=ct.indexOf('application/json')>=0?await r.json():{ok:false,error:'HTTP '+r.status};
    if(!r.ok||!d.ok)throw new Error(d.error||'收藏操作失败');
    coMsg(favorite?'✅ 已收藏 '+ticker:'✅ 已取消收藏 '+ticker);
    await coLoad(false);
  }catch(e){coMsg('❌ '+e.message,true);if(btn){btn.disabled=false;btn.textContent=old}}
}
async function coReveal(ticker,kind,btn){
  const labels={filings:'财报文件',diagnosis:'诊断报告',earnings:'电话纪要'};
  const old=btn?btn.textContent:'';let missing=false;
  if(btn){btn.disabled=true;btn.textContent='打开中…'}
  try{
    const r=await fetch(BASE+'/invest/api/company/reveal',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ticker:ticker,kind:kind})});
    const ct=r.headers.get('content-type')||'';
    const d=ct.indexOf('application/json')>=0?await r.json():{ok:false,error:'HTTP '+r.status};
    if(!r.ok||!d.ok){
      if(d.code==='DIR_NOT_FOUND'||d.code==='FILE_NOT_FOUND'){missing=true;if(btn){btn.disabled=true;btn.title=kind==='earnings'?'文件不存在':'目录不存在'}}
      throw new Error(d.error||'打开失败');
    }
    coMsg('✅ 已打开'+(labels[kind]||'报告')+(kind==='earnings'?'文件':'目录'));
  }catch(e){coMsg('❌ '+e.message,true)}
  finally{if(btn){btn.textContent=old;if(!missing)btn.disabled=false}}
}
(function(){
  const grid=coEl('coGrid');
  if(grid)grid.addEventListener('click',function(e){
    const detail=e.target.closest('[data-co-detail]');
    if(detail){coDetail(detail.dataset.coDetail);return}
    const fav=e.target.closest('[data-co-fav]');
    if(fav&&!fav.disabled){coToggleFavorite(fav.dataset.coFav,fav.dataset.coFavOn==='1',fav);return}
    const reveal=e.target.closest('[data-co-reveal]');
    if(reveal&&!reveal.disabled)coReveal(reveal.dataset.ticker,reveal.dataset.coReveal,reveal);
  });
  const scope=coEl('coScope');
  if(scope)scope.addEventListener('click',function(e){
    const btn=e.target.closest('[data-co-scope]');
    if(!btn||btn.dataset.coScope===CO.scope)return;
    CO.scope=btn.dataset.coScope;
    scope.querySelectorAll('[data-co-scope]').forEach(function(b){b.classList.toggle('is-active',b===btn)});
    coLoad(false);
  });
  const refreshBtn=coEl('coRefreshBtn');
  if(refreshBtn)refreshBtn.addEventListener('click',function(){coLoad(true)});
})();
window.addEventListener('load',function(){
  if(typeof stShowTab==='function')stShowTab('companies');
  if(!CO.loaded)coLoad(false);
});
`
