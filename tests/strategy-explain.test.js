/**
 * Explain tests: the diagnosis judges a SINGLE reference date (the window is
 * derived, not requested), compares every strategy's key indicators against the
 * thresholds its rules demand, and says which knob would flip a failing strategy.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { explainStrategy } from '../lib/application/strategy/explain.js'
import { renderExplain } from '../lib/interaction/view/backtestExplainMarkdown.js'
import { closeStore, createStore } from '../lib/infra/db/store.js'

let root
let config
let bars
let store

/** @param {Date} date */
function iso(date) {
  return date.toISOString().slice(0, 10)
}

/** Three years of weekday bars: a flat, wavy base with one breakout bar at 530. */
function makeBars(count) {
  const out = []
  const cursor = new Date(Date.UTC(2021, 0, 4))
  while (out.length < count) {
    const day = cursor.getUTCDay()
    if (day !== 0 && day !== 6) {
      const i = out.length
      const base = 100 + Math.sin(i / 3) * 0.5
      const close = i === 530 ? base * 1.05 : base
      out.push({
        timeKey: iso(cursor),
        date: iso(cursor),
        open: close * 0.995,
        high: close * 1.01,
        low: close * 0.99,
        close,
        volume: i === 530 ? 2000000 : 1000000
      })
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return out
}

before(() => {
  root = mkdtempSync(join(tmpdir(), 'invest-explain-'))
  config = {
    paths: { db: join(root, 'fin.db') },
    storage: { medium: 'sqlite' },
    sources: { futu: { enabled: false, openDHost: '127.0.0.1', openDPort: 11111 } },
    strategy: {
      kline: { ktype: 'K_DAY', autype: 'QFQ', maxCount: 1000, pageDelayMs: 0, maxAgeDays: 7, maxWindowYears: 20 },
      backtest: {
        defaultCapital: 1000000,
        fillModel: 'next_open',
        commissionBps: 3,
        minCommission: 0,
        slippageBps: 2,
        stampDutyBps: { CN: 5, HK: 0, US: 0 },
        riskFreeRatePct: 2,
        tradingDaysPerYear: 252,
        lotSize: { US: 1, HK: 100, CN: 100 }
      },
      strategies: { turtle: { enabled: true, params: {} }, trend: { enabled: true, params: {} } }
    }
  }
  bars = makeBars(560)
  store = createStore(config)
  store.upsertKlines('AAPL', 'US', 'K_DAY', 'QFQ', bars)
})

after(() => {
  closeStore(store)
  rmSync(root, { recursive: true, force: true })
})

const QUIET = () => bars[520].date
const BREAKOUT = () => bars[530].date

test('one reference date drives the whole diagnosis', async () => {
  const report = await explainStrategy(config, { ticker: 'AAPL', date: QUIET(), action: 'buy' })
  // The window is derived from the lookback, and never reads past the date.
  assert.equal(report.window.refDate, QUIET())
  assert.equal(report.window.lookbackYears, 2)
  assert.equal(report.window.refIndexFromEnd, 0, 'the reference bar is the last bar')
  assert.ok(report.window.start < QUIET())
  assert.equal(report.action.id, 'buy')
  assert.equal(report.strategy.id, 'turtle')
  assert.equal(report.verdict.satisfied, false)
  assert.equal(report.verdict.passed, 2)
  assert.equal(report.verdict.total, 3)
  assert.ok(report.verdict.summary.includes(QUIET()))
})

test('every strategy is compared on the same bar, indicator by indicator', async () => {
  const report = await explainStrategy(config, { ticker: 'AAPL', date: QUIET(), action: 'buy' })
  assert.ok(report.strategies.length >= 2)
  assert.equal(report.strategies.filter((row) => row.target).length, 1)
  for (const row of report.strategies) {
    // Stage 1 carries the verdict; stage 2 carries the indicator-vs-threshold rows.
    assert.equal(typeof row.satisfied, 'boolean')
    assert.equal(typeof row.passed, 'number')
    assert.ok(row.conditions.length >= 1, row.id + ' exposes its thresholds')
    for (const row2 of row.conditions) {
      assert.ok(row2.label, 'condition is named')
      assert.ok(row2.required, 'condition states the threshold')
      assert.ok(row2.actual != null, 'condition states the actual reading')
    }
  }
  const labels = report.conditions.map((row) => row.label)
  assert.ok(labels.includes('通道突破'))
  const channel = report.conditions.find((row) => row.label === '通道突破')
  assert.equal(channel.satisfied, false)
  assert.ok(channel.required.startsWith('收盘 >'))
  assert.ok(channel.actual.startsWith('收盘'))
  assert.ok(channel.params.length > 0, 'the row names the knob behind the threshold')
})

test('a missed expectation names the reason and the config to change', async () => {
  // Raising the volume floor makes the breakout bar fail its volume gate, which is
  // the one case where a knob is genuinely to blame.
  const report = await explainStrategy(config, {
    ticker: 'AAPL',
    date: BREAKOUT(),
    action: 'buy',
    params: { volumeMultiple: 5 }
  })
  assert.equal(report.verdict.satisfied, false)
  assert.equal(report.conditions.find((row) => row.label === '突破放量').satisfied, false)
  assert.equal(report.reasons.length, 1)
  assert.match(report.reasons[0], /突破放量/)
  assert.match(report.reasons[0], /未满足/)
  const suggestion = report.suggestions.find((item) => item.param === 'volumeMultiple')
  assert.ok(suggestion, 'the volume knob is suggested')
  assert.equal(suggestion.current, 5)
  assert.ok(suggestion.suggested < 5)
  assert.ok(suggestion.path.startsWith('config/strategy/strategy.json'))
  assert.ok(suggestion.path.endsWith('strategies.turtle.params.volumeMultiple'))
  assert.equal(suggestion.condition, '突破放量')
  assert.equal(report.notes.length, 0, 'a real knob exists, so no fallback note')
})

test('the same expectation is satisfied on the breakout bar', async () => {
  const report = await explainStrategy(config, { ticker: 'AAPL', date: BREAKOUT(), action: 'buy' })
  assert.equal(report.verdict.satisfied, true)
  assert.equal(report.verdict.passed, report.verdict.total)
  assert.equal(report.reasons.length, 0)
  assert.equal(report.suggestions.length, 0)
})

test('"hold" flips the verdict: it fails when an entry did fire', async () => {
  const report = await explainStrategy(config, { ticker: 'AAPL', date: BREAKOUT(), action: 'hold' })
  assert.equal(report.verdict.satisfied, false)
  assert.ok(report.reasons.length > 0, 'the firing entry is the reason')
  assert.match(report.reasons[0], /已触发/)
})

test('"exit" without a position explains the missing holding', async () => {
  const report = await explainStrategy(config, { ticker: 'AAPL', date: QUIET(), action: 'exit' })
  assert.equal(report.action.id, 'exit')
  assert.equal(report.conditions[0].label, '已有持仓')
  assert.equal(report.conditions[0].satisfied, false)
  assert.ok(report.notes.some((note) => note.includes('空仓')))
})

test('the markdown report keeps the four comparison stages', async () => {
  const report = await explainStrategy(config, { ticker: 'AAPL', date: QUIET(), action: 'buy' })
  const markdown = renderExplain(report)
  assert.match(markdown, /策略横向对照/)
  assert.match(markdown, /各策略关键指标对照/)
  assert.match(markdown, /未执行该动作的原因/)
  assert.match(markdown, /通道突破/)
})

test('bad input is rejected with a clear message', async () => {
  await assert.rejects(() => explainStrategy(config, { ticker: 'AAPL', date: QUIET(), action: '躺平' }), /unknown action/)
  await assert.rejects(() => explainStrategy(config, { ticker: 'AAPL', action: 'buy' }), /date is required/)
  await assert.rejects(() => explainStrategy(config, { ticker: 'AAPL', date: '2024/01/02' }), /date must be YYYY-MM-DD/)
  await assert.rejects(() => explainStrategy(config, { ticker: 'AAPL', date: QUIET(), lookbackYears: 0 }), /lookbackYears/)
})
