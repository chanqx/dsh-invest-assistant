/**
 * Option recommendation rendering (L1 interaction): Markdown view.
 *
 * Pure functions from a recommendation payload to Markdown. No data access, no
 * orders, no formatting decisions made anywhere else — the tool result and the
 * CLI both render through here so they never disagree.
 * @module lib/interaction/view/optionMarkdown
 */

/** @param {any} value @param {number} digits */
function fixed(value, digits = 2) {
  const num = Number(value)
  return Number.isFinite(num) ? num.toFixed(digits) : '—'
}

/** Percent from a fraction. @param {any} value @param {number} digits */
function pct(value, digits = 1) {
  const num = Number(value)
  return Number.isFinite(num) ? `${(num * 100).toFixed(digits)}%` : '—'
}

/** Money with thousands separators. @param {any} value @param {string} [currency] */
function money(value, currency = '') {
  const num = Number(value)
  if (!Number.isFinite(num)) return '—'
  const text = Math.abs(num).toLocaleString('en-US', { maximumFractionDigits: 0 })
  return `${num < 0 ? '-' : ''}${text}${currency ? ` ${currency}` : ''}`
}

/**
 * One leg as a human line, e.g. `+1 AAPL260115C220000`.
 * @param {any} leg
 */
function legText(leg) {
  const side = Number(leg.side) > 0 ? '买入' : '卖出'
  return `${side} ${Math.abs(Number(leg.quantity) || 1)} 张 ${leg.optionCode}（${leg.type} ${leg.strike}）`
}

/**
 * Confidence-score glossary, so a report explains its own input scale.
 * @param {number|null} confidence
 */
export function confidenceLabel(confidence) {
  const score = Number(confidence)
  if (!Number.isFinite(score)) return '未提供'
  if (score >= 90) return '非常有信心'
  if (score >= 80) return '相当有信心'
  if (score >= 70) return '比较有信心'
  if (score >= 60) return '信心较低'
  return '信心很弱'
}

/**
 * Render the input and market snapshot section.
 * @param {any} payload
 */
function renderSnapshot(payload) {
  const lines = ['## 输入与市场快照', '']
  const rows = [
    ['标的', `${payload.ticker}（${payload.market ?? '—'}）`],
    ['现价', fixed(payload.spot)],
    ['目标日', payload.targetDate ?? '—'],
    ['目标价', payload.targetPrice === null || payload.targetPrice === undefined ? '—（无方向观点）' : fixed(payload.targetPrice)],
    [
      '信心指数',
      payload.confidence === null || payload.confidence === undefined
        ? '—'
        : `${payload.confidence}（${confidenceLabel(payload.confidence)}）`
    ],
    ['到期日', payload.expiry ?? '—'],
    ['剩余天数', Number.isFinite(Number(payload.tau)) ? `${Math.round(Number(payload.tau) * 365)} 天` : '—'],
    ['账户资金', money(payload.capital, '（计价货币）')]
  ]
  if (Number.isFinite(Number(payload.targetPrice)) && Number.isFinite(Number(payload.spot))) {
    const change = (Number(payload.targetPrice) / Number(payload.spot) - 1) * 100
    rows.splice(4, 0, ['隐含涨跌幅', `${change >= 0 ? '+' : ''}${change.toFixed(2)}%`])
  }
  lines.push('| 项目 | 值 |', '| --- | --- |')
  for (const [key, value] of rows) lines.push(`| ${key} | ${value} |`)
  lines.push('')
  const volRows = [
    ['ATM 隐含波动率', payload.atmIv === null || payload.atmIv === undefined ? '—' : pct(payload.atmIv)],
    ['历史波动率 HV', payload.hv === null || payload.hv === undefined ? '—' : pct(payload.hv)],
    ['IV / HV', fixed(payload.ivHvRatio, 2)],
    ['建模波动率 σ', pct(payload.sigma)],
    ['σ 来源', sigmaSourceLabel(payload.sigmaSource)],
    ['合约池', `${payload.pool?.accepted ?? 0} / ${payload.pool?.total ?? 0} 通过流动性筛选`],
    ['历史快照', `${payload.history?.dates?.length ?? 0} 个交易日`]
  ]
  lines.push('| 波动率与合约池 | 值 |', '| --- | --- |')
  for (const [key, value] of volRows) lines.push(`| ${key} | ${value} |`)
  lines.push('')
  return lines
}

/** @param {string} source */
function sigmaSourceLabel(source) {
  switch (source) {
    case 'iv':
      return 'ATM IV'
    case 'hv':
      return '历史波动率 HV'
    case 'iv_hv_blend':
      return 'IV 与 HV 混合'
    default:
      return '不可用'
  }
}

/**
 * Render the calibrated distribution section, when the user supplied a view.
 * @param {any} payload
 */
function renderDistribution(payload) {
  const distribution = payload.distribution
  if (!distribution) {
    return ['## 价格分布', '', '未提供目标价与信心指数，本次按市场自己的分布（零漂移 + 市场波动率）评估各组合。', '']
  }
  const lines = ['## 校准后的价格分布', '']
  const driftNote = payload.driftCapped ? '（已按配置上限截断）' : ''
  lines.push(
    `- 隐含年化漂移：${fixed(payload.driftPct, 0)}%${driftNote}`,
    `- 目标价被${payload.direction === 'bear' ? '跌破' : '达到'}的概率：${pct(distribution.probReachTarget)}`,
    `- 方向上${payload.direction === 'bear' ? '偏空' : payload.direction === 'bull' ? '偏多' : '中性'}`,
    ''
  )
  lines.push('| 分位 | 预测日价格 |', '| --- | --- |')
  for (const row of distribution.quantiles ?? []) {
    lines.push(`| ${(Number(row.p) * 100).toFixed(0)}% | ${fixed(row.price)} |`)
  }
  lines.push('')
  return lines
}

/**
 * The main recommendation table.
 * @param {any[]} recommendations
 */
function renderRecommendations(recommendations) {
  const lines = ['## 推荐组合', '']
  if (!recommendations.length) {
    lines.push('没有候选通过风控与正期望检验，详见文末「被拒候选」。', '')
    return lines
  }
  lines.push(
    '| # | 策略族 | 组合 | 成本(每张) | 最大盈利 | 最大亏损 | 盈亏平衡 | 胜率 p | 赔率 b | 凯利 f* | 建议比例 | 张数 | 期望收益 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |'
  )
  recommendations.forEach((item, index) => {
    lines.push(
      `| ${index + 1} | ${familyLabel(item.family)} | ${item.name} | ${money(item.netCostTotal)} | ${item.unboundedProfit ? '无上限' : money(item.maxProfit)} | ${money(item.maxLoss)} | ${(item.breakEvens ?? []).map((price) => fixed(price)).join(' / ') || '—'} | ${fixed(item.p, 3)} | ${fixed(item.b, 2)} | ${fixed(item.fStar, 3)} | ${pct(item.fraction)} | ${item.contracts} | ${pct(item.expectedReturn)} |`
    )
  })
  lines.push('')
  return lines
}

/** @param {string} family */
function familyLabel(family) {
  const labels = {
    input: '用户观点',
    vertical: '垂直价差',
    straddle: '跨式',
    strangle: '宽跨式',
    iron_condor: '铁鹰式',
    butterfly: '蝶式',
    classic: '经典编排'
  }
  return labels[family] ?? family
}

/**
 * Per-family comparison: the best candidate each family produced, side by side.
 * This is what makes the families comparable rather than just listed.
 * @param {any[]} candidates every scored candidate
 */
function renderFamilyComparison(candidates) {
  if (!candidates?.length) return []
  const best = new Map()
  for (const item of candidates) {
    const current = best.get(item.family)
    if (!current || Number(item.fStar) > Number(current.fStar)) best.set(item.family, item)
  }
  if (best.size < 2) return []
  const lines = ['## 策略族横向对比', '', '| 策略族 | 最优组合 | 凯利 f* | 建议比例 | 胜率 p | 期望收益 | 最大亏损 |', '| --- | --- | --- | --- | --- | --- | --- |']
  for (const [family, item] of [...best.entries()].sort((a, b) => Number(b[1].fStar) - Number(a[1].fStar))) {
    lines.push(
      `| ${familyLabel(family)} | ${item.name} | ${fixed(item.fStar, 3)} | ${pct(item.fraction)} | ${fixed(item.p, 3)} | ${pct(item.expectedReturn)} | ${money(item.maxLoss)} |`
    )
  }
  lines.push('')
  return lines
}

/**
 * Leg-level detail for each recommendation: what to actually place, and the risk
 * each structure carries.
 * @param {any[]} recommendations
 */
function renderDetails(recommendations) {
  if (!recommendations.length) return []
  const lines = ['## 组合明细与推荐理由', '']
  recommendations.forEach((item, index) => {
    lines.push(`### ${index + 1}. ${item.name}`, '')
    for (const leg of item.legs ?? []) lines.push(`- ${legText(leg)}（价格 ${fixed(leg.price)}）`)
    lines.push('')
    lines.push(
      `- 合约乘数：${item.multiplier}；每张成本：${money(item.netCostTotal)}；每张最大风险：${money(item.riskPerContract)}`,
      `- 最大盈利：${item.unboundedProfit ? '无上限' : money(item.maxProfit)}；最大亏损：${money(item.maxLoss)}`,
      `- 盈亏平衡：${(item.breakEvens ?? []).map((price) => fixed(price)).join(' / ') || '—'}`,
      `- 胜率 p=${fixed(item.p, 3)}，赔率 b=${fixed(item.b, 2)}，期望收益 ${pct(item.expectedReturn)}`,
      `- 凯利分数 f*=${fixed(item.fStar, 3)}，建议使用资金的 ${pct(item.fraction)}（约 ${money(item.capitalUsed)}）买入 ${item.contracts} 张`,
      `- 组合 delta：${fixed(item.netDelta, 3)}`
    )
    if (item.liquidity) {
      lines.push(
        `- 流动性（最弱一腿）：成交量 ${item.liquidity.volume}，持仓量 ${item.liquidity.openInterest}，最宽买卖价差 ${item.liquidity.worstSpreadPct === null ? '—' : `${fixed(item.liquidity.worstSpreadPct, 1)}%`}`
      )
    }
    if (item.note) lines.push(`- 推荐理由：${item.note}`)
    if (Array.isArray(item.families) && item.families.length > 1) {
      lines.push(`- 该结构同时出现在：${item.families.map(familyLabel).join('、')}`)
    }
    lines.push('')
  })
  return lines
}

/**
 * Rejected candidates, grouped by reason so the list stays readable.
 * @param {any[]} rejected
 */
function renderRejected(rejected) {
  if (!rejected?.length) return []
  const lines = ['## 被拒候选与原因', '']
  for (const item of rejected.slice(0, 20)) {
    lines.push(`- **${familyLabel(item.family)} / ${item.name}**：${item.reason}`)
  }
  if (rejected.length > 20) lines.push(`- ……另有 ${rejected.length - 20} 个候选被拒`)
  lines.push('')
  return lines
}

/**
 * Warnings and the disclaimer that has to accompany any trade suggestion.
 * @param {any} payload
 */
function renderFootnotes(payload) {
  const lines = []
  if (payload.warnings?.length) {
    lines.push('## 数据与计算提示', '')
    for (const warning of payload.warnings) lines.push(`- ${warning}`)
    lines.push('')
  }
  if (payload.strategySkipped?.length) {
    lines.push('## 未生成的策略族', '')
    for (const item of payload.strategySkipped) {
      lines.push(`- ${familyLabel(item.family)}：${item.reason}`)
    }
    lines.push('')
  }
  lines.push(
    '## 免责声明',
    '',
    '本推荐由凯利公式在给定的价格分布假设下计算得出，属于量化参考而非投资建议。' +
      '凯利公式对概率估计高度敏感：信心指数高估会显著放大建议仓位，' +
      '实际交易前请自行复核目标价与信心指数，并使用分数凯利控制风险。' +
      '期权的实际成交价、滑点、保证金与提前指派风险都会改变最终结果。',
    ''
  )
  return lines
}

/**
 * Render one recommendation payload as Markdown.
 * @param {any} payload
 * @returns {string}
 */
export function renderOptionRecommendation(payload) {
  if (!payload?.ok) {
    return `**期权推荐失败**：${payload?.error ?? '未知错误'}`
  }
  const lines = []
  lines.push(`# ${payload.ticker} 期权组合推荐`, '')
  const tags = [
    familyLabel(payload.strategy),
    `策略族：${(payload.families ?? []).map(familyLabel).join('、') || '—'}`,
    payload.cached ? '命中缓存' : '本次计算'
  ]
  lines.push(tags.join(' ｜ '), '')
  if (payload.status === 'empty') {
    lines.push('> ⚠️ 本次没有任何候选通过风控检验，下面列出被拒原因。', '')
  }
  lines.push(...renderSnapshot(payload))
  lines.push(...renderDistribution(payload))
  lines.push(...renderRecommendations(payload.recommendations ?? []))
  // The comparison must see every passing candidate, not just the top N and not
  // just the overflow: the union of both lists is the full ranked set.
  const allPassed = [...(payload.recommendations ?? []), ...(payload.candidates ?? [])]
  lines.push(...renderFamilyComparison(allPassed))
  lines.push(...renderDetails(payload.recommendations ?? []))
  lines.push(...renderRejected(payload.rejected ?? []))
  lines.push(...renderFootnotes(payload))
  return lines.join('\n').trimEnd() + '\n'
}

/**
 * Render the strategy catalog.
 * @param {any} payload
 */
export function renderOptionStrategies(payload) {
  const lines = ['# 期权推荐策略族', '']
  lines.push('| id | 名称 | 依赖用户输入 | 说明 |', '| --- | --- | --- | --- |')
  for (const strategy of payload?.strategies ?? []) {
    lines.push(
      `| ${strategy.id} | ${strategy.name} | ${strategy.requiresInput ? '是' : '否'} | ${strategy.description} |`
    )
  }
  lines.push(
    '',
    '所有策略族共用同一套凯利评分与排名逻辑，因此结果可以在同一张表里横向比较。',
    '`classic` 按 IV/HV 环境自动挑族，`all` 并行运行全部族并统一排名（结构相同的候选会合并）。',
    ''
  )
  return lines.join('\n')
}

/**
 * Render the chain summary.
 * @param {any} payload
 */
export function renderOptionChain(payload) {
  if (!payload?.found) return `**期权链不可用**：${payload?.message ?? '本地没有数据'}`
  const lines = [`# ${payload.ticker} 期权链`, '']
  lines.push(
    `- 快照日期：${payload.tradeDate ?? '—'}`,
    `- 选定到期日：${payload.expiry ?? '—'}`,
    `- 可用到期日：${(payload.expiries ?? []).join('、') || '—'}`,
    `- 合约数：${payload.contractCount}；量价快照：${payload.quoteCount}`,
    `- 历史快照日：${(payload.historyDates ?? []).join('、') || '无'}`,
    ''
  )
  return lines.join('\n')
}

/**
 * Render the stored-runs list.
 * @param {any} payload
 */
export function renderOptionRuns(payload) {
  if (payload?.runId) return renderOptionRecommendation(payload)
  if (!payload?.count) return `**${payload?.message ?? '本地没有期权推荐记录'}**`
  const lines = ['# 期权推荐历史', '', '| runId | 标的 | 策略 | 目标日 | 目标价 | 信心 | 到期日 | 建议数 | 时间 |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- |']
  for (const run of payload.runs ?? []) {
    lines.push(
      `| ${run.runId} | ${run.ticker} | ${familyLabel(run.strategy)} | ${run.targetDate ?? '—'} | ${run.targetPrice ?? '—'} | ${run.confidence ?? '—'} | ${run.expiry ?? '—'} | ${run.recommendationCount} | ${String(run.createdAt ?? '').slice(0, 19).replace('T', ' ')} |`
    )
  }
  lines.push('')
  return lines.join('\n')
}
