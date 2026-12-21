/**
 * Static body markup for the strategy tab of the interactive page.
 *
 * The page is a three-tab shell: the original company-profile view stays the
 * default tab and everything here is opt-in. This module only owns the static
 * skeleton — the strategy menu and the parameter grid are filled at runtime from
 * `/invest/api/strategy/list`, because the knobs belong to the engine registry
 * and must never be duplicated in markup.
 * @module lib/interaction/view/ui/interactiveStrategyMarkup
 */

/** Tab strip shared by all views. */
export const TABS_MARKUP = `
<nav class="tabs" id="mainTabs" role="tablist">
<button class="tab active" data-tab="companies" role="tab" aria-selected="true">公司列表</button>
<button class="tab" data-tab="finance" role="tab" aria-selected="false">财务数据</button>
<button class="tab" data-tab="stockscreen" role="tab" aria-selected="false">条件选股</button>
<button class="tab" data-tab="strategy" role="tab" aria-selected="false">交易策略</button>
</nav>`

/** Strategy tab: menu on the left, parameter form and results on the right. */
export const STRATEGY_MARKUP = `
<div class="page" id="tab-strategy" hidden>
<div class="strategy-shell">
<aside class="strategy-menu"><div class="menu-title">交易策略</div><div id="strategyMenu"><div class="menu-hint">加载策略列表…</div></div></aside>
<section class="strategy-main">
<div class="panel"><div class="panel-head"><h3><span id="stPanelTitle">回测参数</span><span class="panel-sub" id="strategyDesc"></span></h3><span class="spacer"></span><span class="panel-ctrl"><div class="seg-tabs" id="stModeTabs"><button class="seg active" data-mode="backtest">回测</button><button class="seg" data-mode="explain">动作偏差分析</button></div></span></div>
<div class="panel-body">
<div class="form-grid">
<label class="field-block">股票代码<input id="stTicker" placeholder="00700 / AAPL / 600519" value="00700"></label>
<label class="field-block" id="stStartField">开始日期<input id="stStart" type="date"></label>
<label class="field-block" id="stEndField">结束日期<input id="stEnd" type="date"></label>
<label class="field-block">初始资金<input id="stCapital" type="number" min="1" step="10000" value="1000000"></label>
<label class="field-block" id="stPeriodField">统计周期<select id="stPeriod"><option value="quarter" selected>季度</option><option value="half">半年</option><option value="year">年度</option></select></label>
<label class="field-block" id="stDateField" hidden>观察日<input id="stDate" type="date"></label>
</div>
<div class="param-block"><div class="param-head"><h4>策略参数</h4><span class="panel-sub">来自引擎注册表，改动只影响本次回测</span><span class="spacer"></span><button class="btn" id="stResetBtn">恢复默认</button></div><div class="form-grid" id="stParams"></div></div>
<div class="explain-fields" id="stExplainFields" hidden><div class="form-grid">
<label class="field-block">期望动作<select id="stAction"><option value="buy" selected>买入建仓</option><option value="add">加仓</option><option value="exit">卖出离场</option><option value="hold">持有不动</option></select></label>
<label class="field-block">回看年限<input id="stLookback" type="number" min="1" max="20" step="1" value="2"></label>
</div><div class="panel-sub">以观察日收盘为判定日：回看若干年日线满足预热与持仓状态，只用观察日之前的K线，逐策略对照关键指标与阈值。</div></div>
<div class="strategy-actions"><button class="btn primary" id="stRunBtn">运行回测</button><button class="btn" id="stForceBtn">强制重算</button><button class="btn primary" id="stExplainBtn" hidden>运行诊断</button><span id="stStatus" class="strategy-status"></span></div>
</div></div>
<div id="stResult"></div>
</section>
</div>
</div>`
