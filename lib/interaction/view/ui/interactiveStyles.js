/**
 * Stylesheet for the interactive company-profile page.
 * Kept as a plain string so the page stays a single self-contained document
 * with no build step and no external asset request.
 * @module lib/interaction/view/ui/interactiveStyles
 */

export const PAGE_STYLES = `
:root{--up:#e04536;--down:#18a058;--muted:#7c8798;--text:#141b26;--border:#e6eaf2;--accent:#2563eb;--bg:#eef1f7;--radius:14px;--shadow:0 1px 2px rgba(16,24,40,.04),0 8px 24px -14px rgba(16,24,40,.22)}
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei","Segoe UI",sans-serif;background:var(--bg);color:var(--text);font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased}
header{position:sticky;top:0;z-index:50;background:linear-gradient(135deg,#101a2e 0%,#1e3a8a 46%,#2563eb 100%);color:#fff;padding:16px 28px;display:flex;align-items:center;gap:22px;flex-wrap:wrap;box-shadow:0 8px 28px -18px rgba(15,23,42,.9)}
header h1{font-size:18px;font-weight:650;letter-spacing:.2px;white-space:nowrap;display:flex;align-items:baseline;gap:8px}
header h1 .brand-icon{width:22px;height:22px;flex:none;align-self:center;border-radius:6px;box-shadow:0 2px 8px -2px rgba(0,0,0,.45)}
header h1 .brand-name{font-weight:650;letter-spacing:.2px}
header h1 small{font-weight:400;opacity:.72;font-size:12px}
.search{display:flex;gap:10px;flex:1;min-width:280px;max-width:720px;flex-wrap:wrap;align-items:center}
.search input{flex:1;min-width:180px;padding:10px 14px;border-radius:10px;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.14);color:#fff;font-size:14px;outline:none;transition:.15s}
.search input::placeholder{color:rgba(255,255,255,.62)}
.search input:focus{background:rgba(255,255,255,.22);border-color:rgba(255,255,255,.5)}
.search select{padding:10px 12px;border-radius:10px;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.14);color:#fff;font-size:14px;cursor:pointer;outline:none}
.search select option{color:#141b26}
.search button{padding:10px 20px;border-radius:10px;border:none;font-size:14px;font-weight:600;cursor:pointer;background:#fbbf24;color:#1f2733;transition:.15s;box-shadow:0 4px 14px -8px rgba(251,191,36,.95)}
.search button:hover{background:#fcd34d}
.search button:disabled{opacity:.6;cursor:not-allowed}
.search .field{display:inline-flex;align-items:center;gap:6px;font-size:13px;color:rgba(255,255,255,.82);white-space:nowrap}
#topStatus{color:#fef3c7;font-size:12px;white-space:nowrap}
.page{max-width:1320px;margin:0 auto;padding:20px 28px 44px}
.meta-line{color:var(--muted);display:none;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:14px;font-size:12.5px}
.meta-line span{background:#fff;border:1px solid var(--border);border-radius:999px;padding:4px 12px}
.meta-line b{color:var(--text);font-weight:600}
.warnings{margin-bottom:14px;padding:11px 14px;background:#fffbeb;border:1px solid #fde68a;border-radius:10px;color:#92400e;display:none;font-size:13px;line-height:1.7}
.warnings.show{display:block}
.panel{background:#fff;border:1px solid var(--border);border-radius:var(--radius);box-shadow:var(--shadow);margin-bottom:16px;overflow:hidden}
.panel-head{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:13px 18px;border-bottom:1px solid var(--border);background:linear-gradient(180deg,#fbfcff,#f6f9fe)}
.panel-head h3{font-size:15px;font-weight:650;display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
.panel-sub{font-size:12px;font-weight:400;color:var(--muted)}
.panel-head .spacer{flex:1}
.panel-body{padding:16px 18px}
.panel-body>.empty{padding:40px 16px}
.empty .big.spin{animation:pulse 1.2s ease-in-out infinite}
@keyframes pulse{0%,100%{opacity:.45;transform:scale(.94)}50%{opacity:1;transform:scale(1)}}
.panel-body.flush{padding:0}
.panel-ctrl{display:inline-flex;gap:6px;align-items:center;font-size:12px;color:var(--muted);flex-wrap:wrap}
.panel-ctrl select,.panel-ctrl input{padding:6px 9px;border:1px solid var(--border);border-radius:8px;font-size:12.5px;outline:none;background:#fff;color:var(--text);transition:.15s}
.panel-ctrl select:focus,.panel-ctrl input:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(37,99,235,.12)}
/* Quarter stepper: number input plus up/down buttons (native spinners hidden). */
.qstep{display:inline-flex;align-items:center;gap:0;border:1px solid var(--border);border-radius:8px;background:#fff;overflow:hidden;vertical-align:middle}
.qstep input.qnum{width:52px;padding:6px 4px;text-align:center;border:none;border-radius:0;font-size:12.5px;outline:none;background:#fff;color:var(--text);-moz-appearance:textfield}
.qstep input.qnum::-webkit-inner-spin-button,.qstep input.qnum::-webkit-outer-spin-button{-webkit-appearance:none;margin:0}
.qstep input.qnum:focus{box-shadow:inset 0 0 0 1px var(--accent)}
.qstep button.qbtn{width:24px;height:30px;border:none;background:#f6f9fe;color:var(--accent);font-size:13px;line-height:1;cursor:pointer;padding:0;transition:.15s}
.qstep button.qbtn:hover{background:#e4edff}
.qstep button.qbtn:active{background:#cbd9ff}
.qstep button.qbtn:disabled{opacity:.45;cursor:not-allowed}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(248px,1fr));gap:14px}
/* 固定列数：只改列数，卡片内边距 / 字号 / 间距全部沿用默认 .cards，
   所以资产表（2 卡）与现金流板块（3 卡）的指标样式完全一致。 */
.cards.cols-2{grid-template-columns:repeat(2,minmax(0,1fr))}
.cards.cols-3{grid-template-columns:repeat(3,minmax(0,1fr))}
.cash-rows{display:flex;flex-direction:column;gap:14px}
.cash-rows .cards{position:relative}
.panel-row{display:grid;grid-template-columns:1fr 1fr;gap:16px;align-items:start}
/* 资产表（2 指标）| 现金流板块（3 指标）：面板宽度按卡片数 2:3 分配，
   使两个板块里的单张卡片宽度一致，而不是面板各占一半。 */
.panel-row.panels-2-3{grid-template-columns:2fr 3fr}
.panel-row>.panel{margin-bottom:16px}
.cash-basis{font-size:11px;color:var(--muted);font-weight:600;letter-spacing:.02em}
.cash-basis.annual{color:#2563eb}
.card{background:#fff;border:1px solid var(--border);border-radius:12px;padding:16px;display:flex;flex-direction:column;gap:10px;transition:.16s}
.card:hover{border-color:#c7d2fe;box-shadow:0 10px 26px -20px rgba(37,99,235,.75)}
.card-title{display:flex;align-items:center;justify-content:space-between;gap:8px}
.card-title .name{font-size:14px;font-weight:600}
.card-title .code{font-size:10.5px;color:var(--muted);background:#f1f4f9;border-radius:6px;padding:2px 7px;white-space:nowrap}
.card-value{font-size:27px;font-weight:700;letter-spacing:-.6px;font-variant-numeric:tabular-nums}
.card-value .unit{font-size:12px;font-weight:400;color:var(--muted);margin-left:6px}
.card-sub{display:flex;align-items:center;gap:10px;color:var(--muted);font-size:12.5px}
.yoy{font-size:12px;font-weight:600;padding:2px 8px;border-radius:999px;white-space:nowrap}
.yoy.up{color:var(--up);background:rgba(224,69,54,.10)}
.yoy.down{color:var(--down);background:rgba(24,160,88,.10)}
.yoy.none{color:var(--muted);background:#f1f4f9}
.card-actions{display:flex;gap:8px;margin-top:auto;padding-top:8px;flex-wrap:wrap}
.btn{display:inline-flex;align-items:center;gap:5px;padding:6px 13px;border-radius:8px;border:1px solid var(--border);background:#fff;cursor:pointer;font-size:12.5px;color:var(--text);transition:.15s;line-height:1.2}
.btn:hover{border-color:var(--accent);color:var(--accent)}
/* 透明底按钮（趋势图 / 构建类）：去掉填充色，只保留描边；图标使用亮色描边突出。 */
.btn.primary{background:transparent;border-color:var(--border);color:var(--text)}
.btn.primary:hover{background:transparent;border-color:var(--accent);color:var(--accent)}
.btn .btn-icon{width:14px;height:14px;flex:none;filter:drop-shadow(0 0 3px rgba(56,189,248,.5))}
.btn:disabled{opacity:.55;cursor:not-allowed}
.item-rows{display:flex;flex-direction:column;gap:8px}
.item-row{display:flex;align-items:center;gap:8px;padding:8px 10px;background:#f8fafc;border-radius:9px;font-size:12.5px;flex-wrap:wrap}
.item-row .i-name{color:var(--muted);width:82px;flex-shrink:0}
.item-row .i-val{font-weight:600;min-width:92px;font-variant-numeric:tabular-nums}
.item-row .i-actions{margin-left:auto;display:flex;gap:8px}
.link-btn{background:none;border:none;color:var(--accent);cursor:pointer;font-size:12px;padding:0;transition:.15s}
.link-btn:hover{text-decoration:underline}
.empty{padding:56px 24px;text-align:center;color:var(--muted);line-height:1.9}
.empty .big{font-size:38px;line-height:1;margin-bottom:12px;opacity:.9}
.empty h4{font-size:15px;color:var(--text);font-weight:600;margin-bottom:6px}
.empty .hint{font-size:12.5px;max-width:560px;margin:0 auto}
.footnote{padding:6px 2px 0;color:var(--muted);font-size:11.5px;line-height:1.8}
.modal-mask{display:none;position:fixed;inset:0;background:rgba(15,23,42,.5);backdrop-filter:blur(2px);z-index:100;justify-content:center;align-items:flex-start;padding:40px 16px;overflow-y:auto}
.modal-mask.show{display:flex}
.modal-mask.above{z-index:200}
.modal{background:#fff;border-radius:16px;width:100%;max-width:1080px;padding:20px 22px;box-shadow:0 24px 60px -18px rgba(2,6,23,.5)}
.modal-head{display:flex;align-items:center;gap:12px;margin-bottom:14px;flex-wrap:wrap}
.modal-head h2{font-size:16px;font-weight:650}
.modal-head .ctrl{display:flex;align-items:center;gap:6px;font-size:12.5px;color:var(--muted)}
.modal-head select,.modal-head input{padding:5px 9px;border:1px solid var(--border);border-radius:8px;font-size:12.5px;outline:none;background:#fff;color:var(--text)}
.modal-head .spacer{flex:1}
.close-btn{border:none;background:#f1f4f9;width:30px;height:30px;border-radius:50%;cursor:pointer;font-size:14px;color:var(--muted);transition:.15s}
.close-btn:hover{background:#e5e8ef;color:var(--text)}
#trendChart{width:100%;height:420px}
.modal-msg{padding:44px;text-align:center;color:var(--muted);display:none}
.modal-msg.show{display:block}
.comp-wrap{border:1px solid var(--border);border-radius:12px;max-height:68vh;overflow:auto}
.comp-table{width:100%;border-collapse:collapse;font-size:12.5px}
.comp-table th,.comp-table td{border-bottom:1px solid #f1f4f9;padding:8px 12px;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.comp-table thead th{background:#f8fafc;position:sticky;top:0;z-index:2;font-weight:600}
.comp-table .name-cell{text-align:left;position:sticky;left:0;background:#fff;z-index:1;box-shadow:2px 0 8px -6px rgba(0,0,0,.2);min-width:210px}
.comp-table thead .name-col{text-align:left;position:sticky;left:0;z-index:3;background:#f8fafc;min-width:210px}
.comp-table tbody tr:hover td{background:#f8fafc}
.comp-table tbody tr.target td{background:#eff6ff;font-weight:600}
/* 分部构成：下级分部为整行分组（▼/▶ 折叠），指标行缩进在下级分部之下。 */
.comp-table tbody tr.seg-group td{background:#eef2ff}
.comp-table tbody tr.seg-group:hover td{background:#e6ecff}
.comp-table tbody tr.seg-group .name-cell{background:#eef2ff}
.comp-table .seg-group-cell{padding:0}
.seg-group-name{font-weight:600;color:#4338ca;cursor:pointer}
.seg-group-name:hover{text-decoration:underline}
.group-trend{font-size:10.5px;color:var(--accent);cursor:pointer;margin-left:8px;opacity:.85}
.group-trend:hover{text-decoration:underline;opacity:1}
.c-val{font-weight:600}
.c-ratio{font-size:10.5px;color:var(--muted);font-weight:400;margin-top:1px}
.c-yoy{font-size:10.5px;font-weight:500;margin-top:1px}
.c-yoy.up{color:var(--up)}
.c-yoy.down{color:var(--down)}
.basis-hint{font-size:11.5px;color:var(--muted)}
.toggle{display:inline-block;width:14px;color:var(--muted);cursor:pointer;user-select:none}
.metric-link{cursor:pointer}
.metric-link:hover{color:var(--accent);text-decoration:underline}
.comp-toolbar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:0 0 12px;font-size:12.5px;color:var(--muted)}
.comp-toolbar .lbl{white-space:nowrap}
.comp-toolbar .hint{font-size:11.5px;opacity:.85}
.comp-toolbar select{padding:6px 9px;border:1px solid var(--border);border-radius:8px;font-size:12.5px;background:#fff;color:var(--text);outline:none}
.comp-toolbar select:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(37,99,235,.12)}
.tag-derived{font-style:normal;font-size:10px;color:#92400e;background:#fef3c7;border-radius:5px;padding:1px 5px;margin-left:6px}
.build-tip{font-size:12.5px;color:var(--muted);line-height:1.8;background:#f8fafc;border:1px solid var(--border);border-radius:10px;padding:12px 14px}
/* ---- 顶部 tab 栏 ---- */
[hidden]{display:none!important}
.tabs{display:flex;gap:4px;align-items:center;padding:0 22px;background:#fff;border-bottom:1px solid var(--border);position:sticky;top:0;z-index:20}
.tabs .tab{appearance:none;border:0;background:transparent;padding:12px 16px;font-size:13.5px;font-weight:600;color:var(--muted);cursor:pointer;border-bottom:2px solid transparent;transition:color .15s,border-color .15s}
.tabs .tab:hover{color:var(--text)}
.tabs .tab.active{color:var(--accent);border-bottom-color:var(--accent)}
/* ---- 财务数据 tab 内的查询栏 ---- */
/* 搜索栏从 sticky header 移入财务 tab，避免切换标签时被隐藏；这里改成浅色底。 */
#tab-finance>.search{background:#fff;border:1px solid var(--border);border-radius:12px;padding:12px 14px;margin-bottom:14px;box-shadow:var(--shadow);max-width:none}
#tab-finance>.search input{flex:1;min-width:180px;padding:10px 14px;border-radius:10px;border:1px solid var(--border);background:#fff;color:var(--text);font-size:14px;outline:none;transition:.15s}
#tab-finance>.search input::placeholder{color:var(--muted)}
#tab-finance>.search input:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(37,99,235,.12)}
/* ticker 输入框收窄约一半，把腾出的空间让给状态提示 */
#tab-finance>.search #tickerInput{flex:0 0 32%;width:32%;min-width:160px}
#tab-finance>.search .field{color:var(--muted)}
#tab-finance>.search button{padding:10px 20px;border-radius:10px;border:none;font-size:14px;font-weight:600;cursor:pointer;background:var(--accent);color:#fff;transition:.15s}
#tab-finance>.search button:hover{background:#1d4ed8}
/* 状态提示占据余下宽度；旧选择器 > 为直接子元素、始终未命中，导致浅色 #fef3c7 在白底上不可读 */
#tab-finance .search #topStatus{flex:1;min-width:200px;white-space:normal;color:var(--text);font-weight:600;line-height:1.4}
/* ---- 条件选股 tab ---- */
.ss-note{font-size:12.5px;color:var(--muted);line-height:1.7;background:#f8fafc;border:1px solid var(--border);border-radius:10px;padding:10px 12px;margin-bottom:12px}
.ss-filters{margin-top:14px;padding-top:12px;border-top:1px dashed var(--border)}
.ss-filters-head{display:flex;align-items:baseline;gap:8px;margin-bottom:10px}
.ss-filters-head b{font-size:13px;font-weight:600}
.ss-filter-row{display:grid;grid-template-columns:1.1fr 1.4fr .8fr .8fr auto auto auto;gap:8px;align-items:center;margin-bottom:8px;padding:8px;background:#f8fafc;border:1px solid var(--border);border-radius:10px}
.ss-filter-row select,.ss-filter-row input[type=number]{padding:7px 9px;border:1px solid var(--border);border-radius:8px;font-size:12.5px;font-family:inherit;background:#fff;color:var(--text);outline:none;width:100%;min-width:0}
.ss-filter-row select:focus,.ss-filter-row input:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(37,99,235,.1)}
.ss-filter-row .ss-inc{display:inline-flex;align-items:center;gap:3px;font-size:11.5px;color:var(--muted);white-space:nowrap}
.ss-filter-row .ss-term{display:inline-flex;align-items:center;gap:4px;font-size:11.5px;color:var(--muted);white-space:nowrap}
.ss-filter-row .ss-term select{width:auto}
.ss-filter-row .ss-del{appearance:none;border:1px solid var(--border);background:#fff;border-radius:8px;padding:6px 9px;cursor:pointer;color:var(--muted);font-size:13px}
.ss-filter-row .ss-del:hover{color:var(--up);border-color:var(--up)}
.ss-md{margin-top:12px;font-size:12px;color:var(--muted)}
.ss-md summary{cursor:pointer;color:var(--accent)}
.ss-md pre{margin-top:8px;padding:10px;background:#f8fafc;border:1px solid var(--border);border-radius:8px;overflow:auto;white-space:pre-wrap;font-size:11.5px}
@media(max-width:860px){.ss-filter-row{grid-template-columns:1fr 1fr}.ss-filter-row .ss-del{justify-self:start}}
/* ---- 交易策略 tab ---- */
.strategy-shell{display:flex;gap:14px;align-items:flex-start;padding:14px 22px 32px}
.strategy-menu{flex:0 0 190px;display:flex;flex-direction:column;gap:6px;background:#fff;border:1px solid var(--border);border-radius:12px;padding:10px}
.strategy-menu .menu-title{font-size:11.5px;font-weight:600;color:var(--muted);letter-spacing:.04em;padding:2px 4px 6px}
.strategy-menu .menu-item{appearance:none;display:flex;flex-direction:column;gap:2px;text-align:left;border:1px solid transparent;background:#f8fafc;border-radius:9px;padding:9px 11px;cursor:pointer;font-family:inherit}
.strategy-menu .menu-item:hover{background:#eef2fb}
.strategy-menu .menu-item.active{background:#eff4ff;border-color:rgba(37,99,235,.35)}
.strategy-menu .mi-name{font-size:13px;font-weight:600;color:var(--text)}
.strategy-menu .menu-item.active .mi-name{color:var(--accent)}
.strategy-menu .mi-id{font-size:11px;color:var(--muted);font-family:ui-monospace,Menlo,monospace}
.strategy-menu .menu-hint{font-size:12px;color:var(--muted);padding:8px 10px;line-height:1.6}
.strategy-main{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:12px}
/* 回测 / 动作偏差分析：同一块参数区按模式切换，避免再复制一套表单。 */
.seg-tabs{display:inline-flex;gap:2px;padding:2px;background:#f1f5f9;border:1px solid var(--border);border-radius:9px}
.seg-tabs .seg{appearance:none;border:0;background:transparent;border-radius:7px;padding:5px 12px;font-size:12.5px;font-weight:600;font-family:inherit;color:var(--muted);cursor:pointer;transition:.15s}
.seg-tabs .seg:hover{color:var(--text)}
.seg-tabs .seg.active{background:#fff;color:var(--accent);box-shadow:0 1px 2px rgba(15,23,42,.08)}
.explain-fields{margin-top:14px;padding-top:12px;border-top:1px dashed var(--border)}
.explain-fields .panel-sub{display:block;margin-top:8px;font-size:11.5px;color:var(--muted)}
.explain-verdict{display:flex;align-items:center;gap:10px;padding:12px 14px;border-radius:10px;border:1px solid var(--border);background:#f8fafc;font-size:13px;line-height:1.7}
.explain-verdict.ok{background:#f0fdf4;border-color:#bbf7d0;color:#166534}
.explain-verdict.bad{background:#fef2f2;border-color:#fecaca;color:#991b1b}
.explain-reasons{margin:8px 0 0;padding-left:20px;font-size:13px;line-height:1.8;color:var(--text)}
.explain-notes{margin-top:10px;font-size:12.5px;line-height:1.8;color:var(--muted)}
.explain-notes div{padding:6px 0}
.explain-block{margin-bottom:16px}
.explain-block h4{margin:0 0 6px;font-size:13px;font-weight:600;color:var(--text)}
.panel-body h4{font-size:13px;font-weight:600;color:var(--text);margin:14px 0 6px}
.st-table tr.hit td{background:#f0fdf4}
.st-table tr.miss td{background:#fef2f2}
.st-table code{font-family:ui-monospace,Menlo,monospace;font-size:11.5px;background:#f1f5f9;padding:1px 5px;border-radius:5px}
.strategy-form{background:#fff;border:1px solid var(--border);border-radius:12px;padding:14px 16px}
.form-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px 12px}
.field-block{display:flex;flex-direction:column;gap:5px;font-size:12px;color:var(--muted)}
.field-block input,.field-block select{padding:8px 10px;border:1px solid var(--border);border-radius:8px;font-size:13px;font-family:inherit;background:#fff;color:var(--text);outline:none;box-sizing:border-box;width:100%}
.field-block input:focus,.field-block select:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(37,99,235,.12)}
.field-check{flex-direction:row;align-items:center;gap:8px;font-size:13px;color:var(--text);padding-top:16px}
.field-check input{width:auto;margin:0}
.param-block{margin-top:14px;padding-top:12px;border-top:1px dashed var(--border)}
.param-head{display:flex;align-items:center;gap:8px;margin-bottom:10px}
.param-head h4{margin:0;font-size:13px;font-weight:600;color:var(--text)}
.param-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px 12px}
.strategy-actions{display:flex;gap:8px;align-items:center;margin-top:14px;flex-wrap:wrap}
.strategy-actions button{appearance:none;border:1px solid var(--border);background:#fff;border-radius:8px;padding:8px 16px;font-size:13px;font-weight:600;font-family:inherit;cursor:pointer;color:var(--text)}
.strategy-actions button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
.strategy-actions button:hover{filter:brightness(.97)}
.strategy-actions button:disabled{opacity:.55;cursor:progress}
.strategy-status{font-size:12.5px;color:var(--muted)}
.strategy-status.bad{color:var(--down)}
.st-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px}
.st-card{background:#f8fafc;border:1px solid var(--border);border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:4px}
.sc-label{font-size:11.5px;color:var(--muted)}
.sc-value{font-size:19px;font-weight:650;font-variant-numeric:tabular-nums;color:var(--text)}
.sc-value.up{color:var(--up)}
.sc-value.down{color:var(--down)}
.st-table{width:100%;border-collapse:collapse;font-size:12.5px}
.st-table th,.st-table td{padding:7px 9px;border-bottom:1px solid var(--border);text-align:left;white-space:nowrap}
.st-table th{font-size:11.5px;color:var(--muted);font-weight:600;background:#f8fafc;position:sticky;top:0}
.st-table td.num,.st-table th.num{text-align:right;font-variant-numeric:tabular-nums}
.st-table td.up{color:var(--up)}
.st-table td.down{color:var(--down)}
.st-table td.period{font-weight:600}
.st-table tr.total td{font-weight:650;background:#f8fafc}
.table-wrap{overflow:auto;max-height:520px;border:1px solid var(--border);border-radius:10px}
.panel-msg{font-size:12.5px;color:var(--muted);padding:8px 0}
@media(max-width:860px){
.panel-row{grid-template-columns:1fr;gap:0}
header{padding:13px 14px;gap:10px}
header h1{font-size:16px}
header h1 small{display:none}
.page{padding:14px 12px 32px}
.panel-head{padding:12px 14px}
.panel-body{padding:14px}
.cards{grid-template-columns:1fr}
.cards.cols-2,.cards.cols-3{grid-template-columns:1fr}
.panel-row.panels-2-3{grid-template-columns:1fr}
#trendChart{height:320px}
.modal{padding:16px}
.comp-table .name-cell,.comp-table thead .name-col{min-width:150px}
}
@media(max-width:540px){
.search{min-width:0;gap:8px}
.search input{min-width:110px;flex:1 1 100%}
.search select{flex:1 1 auto}
.search button{flex:1 1 100%}
.panel-ctrl{width:100%}
.card-value{font-size:24px}
.modal-mask{padding:12px 8px}
}`
