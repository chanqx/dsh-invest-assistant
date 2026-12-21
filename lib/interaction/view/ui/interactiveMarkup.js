/**
 * Static body markup for the interactive company-profile page: header controls,
 * dashboard mount point and the two modal shells (trend / composition).
 *
 * The body is a four-tab shell: this module owns the `财务数据` tab (the original
 * dossier view), `interactiveCompanyMarkup.js` owns `公司列表`, and the sibling
 * stock-screen / strategy modules own their respective tabs.
 * @module lib/interaction/view/ui/interactiveMarkup
 */
import { STRATEGY_MARKUP, TABS_MARKUP } from './interactiveStrategyMarkup.js'
import { STOCK_SCREEN_MARKUP } from './interactiveStockScreenMarkup.js'
import { COMPANY_MARKUP } from './interactiveCompanyMarkup.js'

export const PAGE_MARKUP = `
<header><h1><svg class="brand-icon" viewBox="0 0 64 64" aria-hidden="true"><rect width="64" height="64" rx="14" fill="#0f766e"/><path d="M12 44l10-12 8 7 10-16 12 10" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="50" cy="33" r="4" fill="#fbbf24"/></svg><span class="brand-name">invest-assistant</span><small>选股 · 诊断 · 策略</small></h1></header>
${TABS_MARKUP}
${COMPANY_MARKUP}
<div class="page" id="tab-finance" hidden><div class="search">
<input id="tickerInput" placeholder="输入股票代码，如 00700 / BABA / 600519" value="00700">
<span class="field">季度数<span class="qstep" title="季度数"><button class="qbtn" data-step-target="rangeQ" data-step="-1" aria-label="减少季度数">−</button><input class="qnum" id="rangeQ" type="number" min="1" max="64" value="16" aria-label="季度数"><button class="qbtn" data-step-target="rangeQ" data-step="1" aria-label="增加季度数">+</button></span></span>
<button id="searchBtn">查询</button><span id="topStatus"></span></div><div class="meta-line" id="metaLine"></div><div class="warnings" id="warningsBox"></div>
<div id="dashboard"><div class="panel"><div class="panel-body"><div class="empty"><div class="big">📈</div><h4>尚未载入公司档案</h4><div class="hint">输入股票代码后点击「查询」读取本地 fin.db；数据不全时，在对应板块点击「构建」按需采集。核心指标展示最近季度数值与同比，「趋势」查看折线图，「构成」查看历年表格。</div></div></div></div></div>
<div class="footnote" id="footnote" style="display:none">说明：金额单位为百万原币种；红涨绿跌；趋势弹窗支持「连续趋势 / 同季度跨年对比」；构成表小字为占比与同比。数据以本地 fin.db 为准。</div></div>
${STOCK_SCREEN_MARKUP}
${STRATEGY_MARKUP}
<div class="modal-mask" id="trendModal"><div class="modal"><div class="modal-head"><h2 id="trendTitle">趋势</h2><span class="ctrl" id="trendViewCtrl">视图<select id="trendView"><option value="line">连续趋势</option><option value="quarter">同季度对比</option></select></span><span class="spacer"></span><span class="ctrl">季度数<span class="qstep" title="季度数"><button class="qbtn" data-step-target="trendQuarters" data-step="-1" aria-label="减少季度数">−</button><input class="qnum" id="trendQuarters" type="number" min="1" max="64" value="16" aria-label="趋势季度数"><button class="qbtn" data-step-target="trendQuarters" data-step="1" aria-label="增加季度数">+</button></span></span><button class="close-btn" data-close="trendModal">✕</button></div><div id="trendChart"></div><div class="modal-msg" id="trendMsg"></div></div></div>
<div class="modal-mask" id="compModal"><div class="modal"><div class="modal-head"><h2 id="compTitle">构成</h2><span class="basis-hint" id="compBasis"></span><span class="spacer"></span><span class="ctrl">季度数<span class="qstep" title="季度数"><button class="qbtn" data-step-target="compQuarters" data-step="-1" aria-label="减少季度数">−</button><input class="qnum" id="compQuarters" type="number" min="1" max="64" value="16" aria-label="构成季度数"><button class="qbtn" data-step-target="compQuarters" data-step="1" aria-label="增加季度数">+</button></span></span><button class="close-btn" data-close="compModal">✕</button></div><div class="comp-wrap" id="compTree"></div><div class="modal-msg" id="compMsg"></div></div></div>
`
