/**
 * Company-list tab cards. Kept as a plain string so the page remains a
 * single self-contained document with no build step or external assets.
 * @module lib/interaction/view/ui/interactiveCompanyStyles
 */
export const COMPANY_STYLES = `
#tab-companies{padding-top:24px}
.co-head{display:flex;align-items:flex-start;gap:16px;justify-content:space-between;flex-wrap:wrap;margin-bottom:16px}
.co-head h2{font-size:21px;font-weight:650;letter-spacing:.2px}
.co-head p{font-size:12.5px;color:var(--muted);margin-top:4px}
.co-toolbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.co-status{font-size:12px;color:var(--muted)}
.co-status.bad{color:#b42318}
.co-refresh{padding:8px 16px;border:1px solid var(--border);border-radius:9px;background:#fff;color:var(--accent);font-weight:600;cursor:pointer;box-shadow:var(--shadow)}
.co-refresh:hover{border-color:#bfdbfe;background:#eff6ff}
.co-refresh:disabled{opacity:.55;cursor:not-allowed}
.co-scope{display:inline-flex;border:1px solid var(--border);border-radius:9px;overflow:hidden;background:#fff;box-shadow:var(--shadow)}
.co-scope-btn{border:0;background:#fff;color:var(--muted);padding:8px 13px;font-size:12px;cursor:pointer}
.co-scope-btn+.co-scope-btn{border-left:1px solid var(--border)}
.co-scope-btn:hover{background:#f8fbff;color:var(--accent)}
.co-scope-btn.is-active{background:#eff6ff;color:#1d4ed8;font-weight:650}
.co-warnings{margin-bottom:14px;padding:11px 14px;background:#fffbeb;border:1px solid #fde68a;border-radius:10px;color:#92400e;font-size:12.5px;line-height:1.7}
.co-warnings[hidden]{display:none}
.co-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(410px,1fr));gap:16px;align-items:stretch}
.co-card{display:flex;flex-direction:column;background:#fff;border:1px solid var(--border);border-radius:var(--radius);box-shadow:var(--shadow);padding:18px;min-width:0;transition:border-color .15s,transform .15s}
.co-card:hover{border-color:#bfdbfe;transform:translateY(-1px)}
.co-card-top{display:flex;justify-content:space-between;align-items:flex-start;gap:12px}
.co-name{font-size:16px;font-weight:650;line-height:1.4;overflow-wrap:anywhere}
.co-id{font-size:12px;color:var(--muted);margin-top:3px;overflow-wrap:anywhere}
.co-market{flex:none;font-size:11px;color:#1d4ed8;background:#eff6ff;border:1px solid #dbeafe;border-radius:999px;padding:2px 8px;white-space:nowrap}
.co-price{font-size:25px;font-weight:700;letter-spacing:.1px;margin-top:14px;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.co-quote{font-size:11.5px;color:var(--muted);margin-top:2px;line-height:1.5}
.co-metrics{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:15px}
.co-metric{border:1px solid var(--border);border-radius:10px;padding:9px 11px;min-width:0;background:#fafcff}
.co-metric-label{font-size:11.5px;color:var(--muted)}
.co-metric-value{font-size:15px;font-weight:650;margin-top:2px;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.co-metric-basis{font-size:10.5px;color:var(--muted);margin-top:2px;line-height:1.4;overflow-wrap:anywhere}
.co-card-warnings{margin-top:11px;padding:8px 10px;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;color:#92400e;font-size:11.5px;line-height:1.55;overflow-wrap:anywhere}
.co-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:15px;padding-top:13px;border-top:1px solid var(--border);font-size:10.5px;color:var(--muted);line-height:1.4}
.co-btns{display:flex;flex-wrap:wrap;gap:7px;margin-top:12px}
.co-btn{border:1px solid var(--border);border-radius:8px;padding:6px 10px;background:#fff;color:var(--text);font-size:12px;cursor:pointer;white-space:nowrap}
.co-btn:hover{border-color:#93c5fd;color:var(--accent);background:#f8fbff}
.co-btn:disabled{opacity:.48;cursor:not-allowed;background:#f8fafc;color:var(--muted)}
.co-btn-primary{border-color:#2563eb;background:#2563eb;color:#fff;font-weight:600}
.co-btn-primary:hover{background:#1d4ed8;color:#fff;border-color:#1d4ed8}
.co-fav.is-on{color:#b45309;border-color:#fcd34d;background:#fffbeb}
.co-fav.is-on:hover{background:#fef3c7;color:#92400e;border-color:#f59e0b}
.co-empty{grid-column:1/-1;background:#fff;border:1px dashed #cbd5e1;border-radius:var(--radius);padding:48px 20px;text-align:center;color:var(--muted)}
.co-empty h4{font-size:15px;color:var(--text);margin-bottom:6px}
.co-empty p{font-size:12.5px;line-height:1.7}
@media(max-width:640px){#tab-companies{padding:16px 14px 36px}.co-grid{grid-template-columns:1fr}.co-head h2{font-size:19px}.co-card{padding:15px}.co-btns{gap:6px}.co-btn{padding:7px 9px}}
`
