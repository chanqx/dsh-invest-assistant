/**
 * Trading-strategy facade (L2 application): expectation diagnosis.
 *
 * Turns the domain's raw per-strategy gate rows into the answer the user actually
 * asked for: "on <date> I expected <action> — what do the key indicators read, does
 * each strategy meet the threshold, and which config knobs would make the ones that
 * do not meet it fire?". Everything here is plain data (tables, reason strings,
 * suggestion objects); Markdown rendering lives in
 * lib/interaction/view/backtestExplainMarkdown.js.
 * @module lib/application/strategy/explain
 */
import { ACTION_LABELS, explainWindow, normalizeAction } from '../../domain/strategy/explain.js'
import { getStrategy } from '../../domain/strategy/registry.js'
import { parseParams } from './params.js'

/** Build the "config/strategy/strategy.json · strategies.<id>.params.<key>" hint. */
function configPath(strategyId, key) {
  if (key === 'enabled') return 'config/strategy/strategy.json → strategies.' + strategyId + '.enabled'
  return 'config/strategy/strategy.json → strategies.' + strategyId + '.params.' + key
}

/** key -> {label, type, options} from the registry's paramSpecs. */
function paramSpecs(strategyId) {
  const map = new Map()
  for (const spec of getStrategy(strategyId).paramSpecs ?? []) map.set(spec.key, spec)
  return map
}

/** @param {any} value */
function shown(value) {
  if (value == null) return null
  if (typeof value === 'boolean') return value
  return value
}

/**
 * One line of "requirement vs actual" for a gate. In "hold" mode the listed gates
 * are the ones that FIRED, so they read as "already triggered" rather than "missed".
 */
function reasonOf(gate, mode) {
  if (mode === 'passed') return '「' + gate.label + '」已触发：要求 ' + gate.required + '，实际 ' + gate.actual
  const gap = Number.isFinite(gate.gap) && gate.gap !== 0 ? '（差距 ' + gate.gap + '）' : ''
  return '「' + gate.label + '」未满足：要求 ' + gate.required + '，实际 ' + gate.actual + gap
}

/**
 * Turn the gates that did not match the expectation into parameter suggestions.
 * Only a failed gate carries `relax` rows: a satisfied condition needs no knob.
 * @param {Array<any>} gates @param {any} params @param {string} strategyId
 * @param {Map<string, any>} specs
 */
function suggestionsOf(gates, params, strategyId, specs) {
  const out = []
  const seen = new Set()
  for (const gate of gates) {
    for (const relax of gate.relax ?? []) {
      if (seen.has(relax.param)) continue
      seen.add(relax.param)
      const spec = specs.get(relax.param)
      out.push({
        param: relax.param,
        label: spec?.label ?? relax.param,
        current: shown(params?.[relax.param] ?? null),
        suggested: relax.value,
        why: relax.why,
        condition: gate.label,
        path: configPath(strategyId, relax.param)
      })
    }
  }
  return out
}

/**
 * Judge one strategy row: satisfied, its gate rows, the reasons for a miss and
 * the knobs that would have flipped it.
 * @param {any} row domain strategy row @param {'buy'|'add'|'exit'|'hold'} action
 */
function judgeRow(row, action) {
  if (row.error) {
    return {
      ...row,
      conditions: [],
      reasons: [],
      suggestions: [],
      notes: ['该策略在观察日无法评估：' + row.error]
    }
  }
  const specs = paramSpecs(row.id)
  const satisfied = row.verdict?.satisfied === true
  // For a failed expectation the culprits are the gates that did NOT match; for
  // "hold" the culprit is the entry gate that DID fire.
  const culprits = satisfied ? [] : (row.gates ?? []).filter((gate) => (action === 'hold' ? gate.satisfied === true : gate.satisfied !== true))
  const reasons = satisfied ? [] : culprits.map((gate) => reasonOf(gate, action === 'hold' ? 'passed' : 'failed'))
  const suggestions = satisfied ? [] : suggestionsOf(culprits, row.params, row.id, specs)
  const notes = []
  const allPassed = (row.gates ?? []).length > 0 && (row.gates ?? []).every((gate) => gate.satisfied === true)
  if (!satisfied && allPassed && action !== 'hold') {
    notes.push('全部条件在观察日已通过，但信号排在下一根开盘才成交：观察日之后的K线不在诊断范围内，所以没有成交记录。')
  }
  if (action === 'add' && !row.position?.shares) notes.push('观察日为空仓，不存在加仓机会；先看「买入建仓」为什么不满足。')
  if (action === 'exit' && !row.position?.shares) notes.push('观察日为空仓，没有需要离场的仓位。')
  for (const gate of culprits) if (gate.note) notes.push(gate.note)
  return {
    ...row,
    conditions: (row.gates ?? []).map((gate) => ({
      key: gate.key,
      label: gate.label,
      required: gate.required,
      actual: gate.actual,
      satisfied: gate.satisfied,
      gap: gate.gap,
      params: (gate.params ?? []).map((key) => specs.get(key)?.label ?? key)
    })),
    reasons,
    suggestions,
    notes
  }
}

/**
 * Explain, for one reference date and one expected action, what every strategy's
 * key indicators read against the thresholds the rules demand.
 *
 * @param {any} config runtime config (loadConfig result)
 * @param {any} input {ticker, date, action, strategy, params, capital, lookbackYears}
 */
export async function explainStrategy(config, input = {}) {
  const ticker = String(input.ticker ?? '').trim()
  if (!ticker) throw new Error('ticker is required')
  const date = String(input.date ?? '').trim()
  if (!date) throw new Error('date is required (YYYY-MM-DD)')
  const action = normalizeAction(input.action ?? 'buy')
  const strategyId = String(input.strategy ?? 'turtle').trim().toLowerCase()
  const params = parseParams(input.params, strategyId)
  const capital = input.capital == null || input.capital === '' ? undefined : Number(input.capital)
  if (capital != null && !(capital > 0)) throw new Error('capital must be a positive number')
  const lookbackYears = input.lookbackYears == null || input.lookbackYears === '' ? undefined : Number(input.lookbackYears)
  if (lookbackYears != null && !(lookbackYears >= 1)) throw new Error('lookbackYears must be at least 1')

  const report = await explainWindow({
    ticker,
    date,
    action,
    strategy: strategyId,
    params,
    capital,
    lookbackYears,
    config
  })

  const rows = report.strategies.map((row) => judgeRow(row, action))
  const target = rows.find((row) => row.target) ?? {}
  const satisfied = target.verdict?.satisfied === true
  const label = ACTION_LABELS[action]
  const summary = satisfied
    ? '在 ' + report.window.refDate + '，' + (target.name ?? strategyId) + ' 已满足「' + label + '」的全部条件。'
    : '在 ' + report.window.refDate + '，' + (target.name ?? strategyId) + ' 不满足「' + label + '」：' +
      (target.verdict?.passed ?? 0) + '/' + (target.verdict?.total ?? 0) + ' 个条件通过。'

  // Nothing to tune means the market itself did not offer the setup; say so instead
  // of inventing a knob value, and point at the strategies that did match.
  const notes = [...(target.notes ?? [])]
  let suggestions = target.suggestions ?? []
  if (!satisfied && !suggestions.length) {
    const alternatives = rows.filter((row) => !row.target && row.verdict?.satisfied === true && !row.error)
    if (alternatives.length) {
      for (const row of alternatives) {
        suggestions.push({
          param: 'enabled',
          label: '切换策略',
          current: null,
          suggested: row.id,
          why: row.name + ' 在同一天满足了「' + label + '」，目标策略当日没有可调出的条件',
          condition: '整体',
          path: configPath(row.id, 'enabled')
        })
      }
    } else if (action === 'hold') {
      notes.push('这些条件在观察日已经触发，说明当天并非「无需动作」的一天：可对照上表把期望动作改成「买入建仓」「加仓」或「卖出离场」。')
    } else if (!notes.length) {
      // Nothing else explained the miss, so say plainly that no knob would help.
      notes.push('未通过的条件都受当日行情限制（放宽参数也无法在当天触发）：可把观察日移到出现信号的日期，或参考上表的横向对照换策略。')
    }
  }

  return {
    ok: true,
    ticker: report.ticker,
    market: report.market,
    action: { id: action, label },
    date: report.date,
    window: report.window,
    strategy: { id: report.strategy.id, name: report.strategy.name, params: report.strategy.params },
    verdict: {
      satisfied,
      summary,
      passed: target.verdict?.passed ?? 0,
      total: target.verdict?.total ?? 0
    },
    position: target.position ?? null,
    indicators: target.indicators ?? [],
    conditions: target.conditions ?? [],
    strategies: rows.map((row) => ({
      id: row.id,
      name: row.name,
      description: row.description,
      target: row.target,
      satisfied: row.verdict?.satisfied === true,
      passed: row.verdict?.passed ?? 0,
      total: row.verdict?.total ?? 0,
      holding: (row.position?.shares ?? 0) > 0,
      indicators: row.indicators ?? [],
      conditions: row.conditions,
      reasons: row.reasons,
      suggestions: row.suggestions,
      notes: row.notes,
      error: row.error
    })),
    reasons: target.reasons ?? [],
    suggestions,
    notes,
    warnings: report.warnings
  }
}
