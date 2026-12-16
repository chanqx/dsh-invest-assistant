/**
 * Static body markup for the stock-screen tab of the interactive page.
 *
 * The tab exposes the structured filters DSL used by invest_stock_screen: each
 * row contributes one filter (simple / financial / cumulative / …) and the
 * request is assembled in interactiveStockScreenClient.js. Factor options are
 * populated at runtime from /invest/api/stock-screen/fields, so the catalog is
 * never duplicated in markup.
 * @module lib/interaction/view/ui/interactiveStockScreenMarkup
 */

/** Stock-screen tab: filter builder + result table. */
export const STOCK_SCREEN_MARKUP = `
<div class="page" id="tab-stockscreen" hidden>
<div class="panel"><div class="panel-head"><h3>条件选股</h3><span class="panel-sub">富途 OpenD 实时选股 · 结构化条件</span></div><div class="panel-body">
<div class="ss-note">需要本机启动并登录富途 OpenD。数值按原始口径填写：市值/成交额为元，PE 为倍数，ROE 等比率填小数（如 0.15 = 15%）。</div>
<div class="form-grid ss-meta">
<label class="field-block">市场<select id="ssMarket"><option value="HK">港股 HK</option><option value="US">美股 US</option><option value="CN">A 股 CN</option><option value="SH">沪市 SH</option><option value="SZ">深市 SZ</option><option value="SG">新加坡 SG</option></select></label>
<label class="field-block">返回字段（逗号分隔，可选）<input id="ssRetrieve" placeholder="默认：股票代码、名字、市值、PE、ROE"></label>
<label class="field-block">每页条数<input id="ssPageCount" type="number" min="1" max="1000" value="50"></label>
<label class="field-block">排序字段（可选）<input id="ssSortField" placeholder="simple.MARKET_CAP"></label>
<label class="field-block">排序方向<select id="ssSortDirection"><option value="DESC">降序 DESC</option><option value="ASC">升序 ASC</option></select></label>
</div>
<div class="ss-filters"><div class="ss-filters-head"><b>筛选条件</b><span class="panel-sub">满足全部条件（AND）</span></div><div id="ssFilterRows"></div><button class="btn" id="ssAddBtn">＋ 添加条件</button></div>
<div class="strategy-actions"><button class="btn primary" id="ssRunBtn">运行筛选</button><button class="btn" id="ssDemoBtn">填入示例（港股大市值低估值）</button><button class="btn" id="ssResetBtn">重置</button><span class="strategy-status" id="ssStatus"></span></div>
</div></div>
<div class="panel"><div class="panel-head"><h3>筛选结果</h3><span class="panel-sub" id="ssSummary"></span></div><div class="panel-body">
<div id="ssResult"><div class="empty"><div class="big">🔎</div><h4>尚未运行筛选</h4><div class="hint">设置条件后点击「运行筛选」；结果表格展示返回字段，下方保留原始 Markdown 便于复制。</div></div></div>
</div></div>
</div>`
