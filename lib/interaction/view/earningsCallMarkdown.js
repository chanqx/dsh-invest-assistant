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

/** Render the per-quarter translation outcome shared by every entry point. */
export function renderTranslations(result) {
  if (!result.translations?.length) {
    if (result.translationNote) return `\n\n**中文版未生成**：${result.translationNote}`
    return ''
  }
  const lines = ['', '**中文对照版**']
  for (const item of result.translations) {
    if (item.cached) {
      lines.push(`- ${item.period}：已存在，直接复用 \`${item.file}\``)
    } else if (item.success) {
      lines.push(`- ${item.period}：${item.turns} 轮 / ${item.chunks} 段已翻译 → \`${item.file}\``)
    } else if (item.error) {
      lines.push(`- ${item.period}：失败（${item.error}）`)
    } else {
      const failed = item.failures?.length ?? 0
      lines.push(`- ${item.period}：${item.turns - failed}/${item.turns} 轮已翻译，${failed} 轮保留英文 → \`${item.file}\``)
    }
  }
  if (result.translationNote) lines.push(`- 说明：${result.translationNote}`)
  return '\n' + lines.join('\n')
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
  const translations = renderTranslations(result)
  if (translations) lines.push(translations)
  if (result.dir) {
    lines.push('')
    lines.push(`目录：\`${result.dir}\``)
  }
  return lines.join('\n')
}
