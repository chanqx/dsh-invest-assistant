/**
 * Stock-screen rendering (L1 interaction): pure Markdown views for tool/API
 * payloads. The domain already produces a Markdown table; these add a stable
 * envelope header and catalog/runs formatting.
 * @module lib/interaction/view/stockScreenMarkdown
 */

/** Render a screen-run payload. */
export function renderScreen(payload) {
  if (!payload?.ok) {
    const lines = ['## 条件选股失败', '', `- 错误: ${payload?.error ?? '未知错误'}`]
    if (payload?.hint) lines.push(`- 提示: ${payload.hint}`)
    if (payload?.unresolved?.length) lines.push('', '## 待补充条件', ...payload.unresolved.map(n => `- ${n}`))
    return lines.join('\n')
  }
  const lines = [
    '## 条件选股', '',
    `- runId: \`${payload.runId ?? '—'}\``,
    `- 市场: ${Array.isArray(payload.market) ? payload.market.join('/') : (payload.market ?? '—')}`,
    `- 结果: 本次 ${payload.count ?? 0} 条 / 命中 ${payload.allCount ?? 0} 条（${payload.pages ?? 1} 页）`,
    `- 时间: ${payload.createdAt ?? '—'}`
  ]
  if (payload.warnings?.length) lines.push('', '## 提示', ...payload.warnings.map(w => `- ${w}`))
  if (payload.markdown) lines.push('', payload.markdown)
  return lines.join('\n')
}

/** Render a factor-catalog payload. */
export function renderFields(payload) {
  if (!payload?.ok) return `## 因子目录查询失败\n\n- ${payload?.error ?? '未知错误'}`
  const lines = ['## 条件选股因子目录', '', `- SDK: ${payload.sdkVersion ?? '—'}，生成时间: ${payload.generatedAt ?? '—'}`, `- 共 ${payload.total ?? 0} 项`]
  for (const [category, enums] of Object.entries(payload.categories ?? {})) {
    lines.push('', `### ${category}`, '', '| 名称 | 编码 | 说明 |', '| --- | --- | --- |')
    for (const e of enums.slice(0, 200)) {
      lines.push(`| ${e.name} | ${e.value ?? '—'} | ${String(e.comment ?? '').replace(/\|/g, '\\|')} |`)
    }
  }
  return lines.join('\n')
}

/** Render stored-run list/detail payload. */
export function renderRuns(payload) {
  if (!payload?.ok) return `## 查询选股记录失败\n\n- ${payload?.error ?? '未知错误'}`
  if (payload.run) {
    const run = payload.run
    return ['## 选股记录详情', '', `- runId: \`${run.id ?? '—'}\``, `- 时间: ${run.createdAt ?? '—'}`, `- 条件数: ${run.request?.filters?.length ?? run.request?.queries?.length ?? 0}`, `- 结果: ${run.result?.count ?? 0} 条`, '', run.markdown ?? ''].join('\n')
  }
  const lines = ['## 选股历史', '', `共 ${payload.count ?? 0} 条`, '', '| runId | 时间 | 市场 | 条数 |', '| --- | --- | --- | --- |']
  for (const run of payload.runs ?? []) lines.push(`| ${run.id} | ${run.createdAt ?? '—'} | ${Array.isArray(run.market) ? run.market.join('/') : (run.market ?? '—')} | ${run.count ?? 0} |`)
  return lines.join('\n')
}

/** One renderer by tool name. */
export function renderPayload(toolName, payload) {
  if (toolName === 'invest_stock_screen_fields') return renderFields(payload)
  if (toolName === 'invest_stock_screen_runs') return renderRuns(payload)
  return renderScreen(payload)
}
