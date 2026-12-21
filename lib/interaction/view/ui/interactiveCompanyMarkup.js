/**
 * Static body markup for the company-list tab: heading, refresh controls,
 * warnings and the card grid mount point. Cards are rendered on the client.
 * @module lib/interaction/view/ui/interactiveCompanyMarkup
 */
export const COMPANY_MARKUP = `
<div class="page" id="tab-companies">
<div class="co-head"><div><h2>公司列表</h2><p>本地 fin_company 公司 · 股价与估值来自行情快照 · ROE 按诊断 TTM 口径</p></div><div class="co-toolbar"><span class="co-status" id="coStatus"></span><button class="co-refresh" id="coRefreshBtn" type="button">刷新</button></div></div>
<div class="co-warnings" id="coWarnings" hidden></div>
<div class="co-grid" id="coGrid"><div class="co-empty"><h4>正在加载公司列表…</h4><p>读取本地 fin_company 并补充行情数据。</p></div></div>
</div>
`
