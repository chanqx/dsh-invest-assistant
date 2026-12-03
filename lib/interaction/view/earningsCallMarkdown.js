/**
 * Earnings-call Markdown view (design: view layer).
 * Pure rendering over query/build results; performs no data access.
 * @module lib/interaction/view/earningsCallMarkdown
 */

/** Render one list as Markdown bullets. */
function bullets(items, describe) {
  return items.map((item) => `- ${describe(item)}`).join('\n')
}

/** Render the read-only query result. */
export function renderQuery(result) {
  const lines = [`## ${result.ticker}（${result.market}）电话会纪要`, '', result.message]
  if (result.files.length) {
    lines.push('')
    lines.push('| 季度 | 文件 | 大小 |')
    lines.push('| --- | --- | --- |')
    for (const file of result.files) {
      lines.push(`| ${file.period} | \`${file.name}\` | ${(file.bytes / 1024).toFixed(1)} KB |`)
    }
  }
  lines.push('')
  lines.push(`目录：\`${result.dir}\``)
  return lines.join('\n')
}

/** Render the build result. */
export function renderBuild(result) {
  const lines = [`## ${result.ticker} 电话会纪要构建`, '', result.message]
  if (result.built?.length) {
    lines.push('')
    lines.push('**新增**')
    lines.push(bullets(result.built, (item) => `${item.period}：${item.turns} 轮 / ${item.wordCount} 词`))
  }
  if (result.skipped?.length) {
    lines.push('')
    lines.push('**已存在，跳过**：' + result.skipped.join('、'))
  }
  if (result.failures?.length) {
    lines.push('')
    lines.push('**失败**')
    lines.push(bullets(result.failures, (item) => `${item.period ?? '—'}：${item.reason}`))
  }
  if (result.dir) {
    lines.push('')
    lines.push(`目录：\`${result.dir}\``)
  }
  return lines.join('\n')
}
