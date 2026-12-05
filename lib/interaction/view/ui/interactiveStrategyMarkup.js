/**
 * Static body markup for the strategy tab of the interactive page.
 *
 * The page is a two-tab shell: the original company-profile view stays the
 * default tab and everything here is opt-in. This module only owns the static
 * skeleton — the strategy menu and the parameter grid are filled at runtime from
 * `/invest/api/strategy/list`, because the knobs belong to the engine registry
 * and must never be duplicated in markup.
 * @module lib/interaction/view/ui/interactiveStrategyMarkup
 */

/** Tab strip shared by both views. */
export const TABS_MARKUP = `
<nav class="tabs" id="mainTabs" role="tablist">
<button class="tab active" data-tab="finance" role="tab" aria-selected="true">财务数据</button>
<button class="tab" data-tab="strategy" role="tab" aria-selected="false">交易策略</button>
</nav>`

/** Strategy tab: menu on the left, parameter form and results on the right. */
export const STRATEGY_MARKUP = `
<div class="page" id="tab-strategy" hidden>
<div class="strategy-shell">
<aside class="strategy-menu"><div class="menu-title">交易策略</div><div id="strategyMenu"><div class="menu-hint">加载策略列表…</div></div></aside>
<section class="strategy-main">
<div class="panel"><div class="panel-head"><h3>回测参数<span class="panel-sub" id="strategyDesc"></span></h3><span class="spacer"></span><span class="panel-ctrl" id="strategyMeta"></span></div>
<div class="panel-body">
<div class="form-grid">
<label class="field-block">股票代码<input id="stTicker" placeholder="00700 / AAPL / 600519" value="00700"></label>
<label class="field-block">开始日期<input id="stStart" type="date"></label>
<label class="field-block">结束日期<input id="stEnd" type="date"></label>
<label class="field-block">初始资金<input id="stCapital" type="number" min="1" step="10000" value="1000000"></label>
<label class="field-block">统计周期<select id="stPeriod"><option value="quarter" selected>季度</option><option value="half">半年</option><option value="year">年度</option></select></label>
</div>
<div class="param-block"><div class="param-head"><h4>策略参数</h4><span class="panel-sub">来自引擎注册表，改动只影响本次回测</span><span class="spacer"></span><button class="btn" id="stResetBtn">恢复默认</button></div><div class="form-grid" id="stParams"></div></div>
<div class="strategy-actions"><button class="btn primary" id="stRunBtn">运行回测</button><button class="btn" id="stForceBtn">强制重算</button><span id="stStatus" class="strategy-status"></span></div>
</div></div>
<div id="stResult"></div>
</section>
</div>
</div>`
