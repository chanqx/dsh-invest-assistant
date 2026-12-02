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
.cash-rows{display:flex;flex-direction:column;gap:14px}
.cash-rows .cards{position:relative}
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
@media(max-width:860px){
header{padding:13px 14px;gap:10px}
header h1{font-size:16px}
header h1 small{display:none}
.page{padding:14px 12px 32px}
.panel-head{padding:12px 14px}
.panel-body{padding:14px}
.cards{grid-template-columns:1fr}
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
