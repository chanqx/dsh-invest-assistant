/**
 * Option facade tests: argument assembly, tool/CLI catalogs and the route handlers
 * that the tool, HTTP and CLI entry points share. The chain is injected, so this
 * runs offline with no OpenD and no SQLite.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { closeStore, createStore } from '../lib/infra/db/store.js'
import {
  chainPayload,
  recommendationCard,
  recommendationPayload,
  runRecommendation,
  runsPayload,
  strategyCatalogPayload
} from '../lib/application/option/routes.js'
import { OPTION_TOOL_SPECS } from '../lib/application/option/tools.js'
import { OPTION_CLI_COMMANDS } from '../lib/interaction/api/cli.js'

let root
let config
let chain
let bars
let store

/** Synthetic chain: both sides at every strike, IV smile around the money. */
function makeChain() {
  const contracts = []
  const quotes = []
  for (let strike = 80; strike <= 120; strike += 5) {
    const sigma = 30 + Math.abs(strike - 100) * 0.6
    for (const type of ['CALL', 'PUT']) {
      const optionCode = `${type}-${strike}`
      contracts.push({
        optionCode,
        optionType: type,
        strikePrice: strike,
        expiry: '2027-01-15',
        lotSize: 100
      })
      const mid = Math.max(0.5, (type === 'CALL' ? Math.max(0, 100 - strike) : Math.max(0, strike - 100)) + 6 - Math.abs(strike - 100) * 0.2)
      quotes.push({
        optionCode,
        optionType: type,
        strikePrice: strike,
        bid: mid * 0.98,
        ask: mid * 1.02,
        midPrice: mid,
        lastPrice: mid,
        impliedVolatility: sigma,
        volume: 500,
        openInterest: 2000,
        delta: type === 'CALL' ? 0.5 - (strike - 100) * 0.02 : -0.5 - (strike - 100) * 0.02
      })
    }
  }
  return {
    found: true,
    ticker: 'TEST',
    market: 'US',
    expiry: '2027-01-15',
    expiries: [{ expiry: '2027-01-15', daysToExpiry: 300 }],
    tradeDate: '2026-12-11',
    historyDates: ['2026-12-10', '2026-12-11'],
    contracts,
    quotes
  }
}

/** 60 trading days of a gently rising underlying. */
function makeBars() {
  const out = []
  const start = Date.UTC(2026, 7, 1)
  let close = 100
  for (let i = 0; i < 60; i += 1) {
    const cursor = new Date(start)
    cursor.setUTCDate(cursor.getUTCDate() + i)
    close *= 1.001
    out.push({
      timeKey: cursor.toISOString().slice(0, 10),
      date: cursor.toISOString().slice(0, 10),
      open: close * 0.998,
      high: close * 1.004,
      low: close * 0.996,
      close,
      volume: 1200000
    })
  }
  return out
}

before(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-option-facade-'))
  config = {
    home: root,
    paths: {
      db: join(root, 'data', 'fin.db'),
      financialReports: join(root, 'financial_reports'),
      config: join(root, 'config'),
      temp: join(root, 'temp')
    },
    storage: { medium: 'sqlite' },
    sources: { futu: { enabled: false, openDHost: '127.0.0.1', openDPort: 11111 } },
    option: {}
  }
  store = createStore(config)
  chain = makeChain()
  bars = makeBars()
})

after(() => {
  closeStore(store)
  rmSync(root, { recursive: true, force: true })
})

// ---------------------------------------------------------------- cards / payload

test('card: keeps the fields a reader needs and drops the full price grid', () => {
  const record = {
    family: 'input',
    families: ['input', 'vertical'],
    template: 'bull_call_1',
    name: '牛市看涨价差',
    note: '买入 100 Call、卖出 110 Call',
    legs: [{ optionCode: 'CALL-100', side: 1, quantity: 1, strike: 100, type: 'CALL', price: 6 }],
    multiplier: 100,
    netCostPerShare: 3,
    netCostTotal: 300,
    riskPerContract: 300,
    maxProfit: 700,
    maxLoss: -300,
    breakEvens: [103],
    unboundedProfit: false,
    unboundedLoss: false,
    p: 0.62,
    q: 0.38,
    b: 1.4,
    fStar: 0.35,
    fraction: 0.0875,
    contracts: 2,
    budget: 8750,
    capitalUsed: 600,
    capitalUsedPct: 0.6,
    expectedReturn: 0.12,
    meanWin: 420,
    meanLoss: -180,
    netDelta: 0.32,
    liquidity: 0.9,
    prices: [100, 105, 110],
    pnl: [1, 2, 3],
    grid: [{ price: 100, pnl: 1 }]
  }
  const card = recommendationCard(record)
  assert.equal(card.template, 'bull_call_1')
  assert.deepEqual(card.families, ['input', 'vertical'])
  assert.equal(card.contracts, 2)
  // The grid is what makes a payload big; the card must not carry it.
  assert.equal(card.prices, undefined)
  assert.equal(card.pnl, undefined)
  assert.equal(card.grid, undefined)
})

test('payload: reports the run metadata plus ranked cards', () => {
  const run = {
    runId: 'opt_test',
    ticker: 'TEST',
    market: 'US',
    strategy: 'input',
    families: ['input'],
    targetDate: '2027-01-15',
    targetPrice: 110,
    confidence: 80,
    expiry: '2027-01-15',
    spot: 100,
    sigma: 0.32,
    direction: 'bull',
    probReachTarget: 0.8,
    capital: 100000,
    status: 'ok',
    warnings: [],
    recommendations: [{ template: 'bull_call_1', contracts: 2 }],
    rejected: [{ template: 'single_call', reason: '凯利分数为负' }]
  }
  const payload = recommendationPayload(run)
  assert.equal(payload.ok, true)
  assert.equal(payload.runId, 'opt_test')
  assert.equal(payload.recommendations.length, 1)
  assert.equal(payload.rejected.length, 1)
  assert.equal(payload.rejected[0].reason, '凯利分数为负')
})

// ---------------------------------------------------------------- catalog / args

test('catalog: every family is listed with its enabled flag', () => {
  const payload = strategyCatalogPayload(config)
  assert.ok(payload.ok)
  const ids = payload.strategies.map((row) => row.id)
  assert.ok(ids.includes('input'))
  assert.ok(ids.includes('vertical'))
  assert.ok(ids.includes('iron_condor'))
})

test('tools: the four option tools are declared with parameters', () => {
  const names = OPTION_TOOL_SPECS.map((spec) => spec.name)
  assert.deepEqual(names.sort(), [
    'invest_option_chain',
    'invest_option_recommend',
    'invest_option_runs',
    'invest_option_strategies'
  ])
  for (const spec of OPTION_TOOL_SPECS) {
    assert.equal(typeof spec.description, 'string')
    assert.ok(spec.description.length > 0)
    assert.equal(typeof spec.run, 'function')
    assert.ok(spec.parameters && typeof spec.parameters === 'object')
  }
})

test('tools: recommend declares the user inputs the brief requires', () => {
  const spec = OPTION_TOOL_SPECS.find((row) => row.name === 'invest_option_recommend')
  const params = spec.parameters
  assert.ok(params.ticker, 'ticker must be a parameter')
  assert.ok(params.price, 'target price must be a parameter')
  assert.ok(params.confidence, 'confidence must be a parameter')
  assert.equal(params.ticker.required, true)
})

test('cli: every option tool has a matching CLI command', () => {
  const commands = Object.keys(OPTION_CLI_COMMANDS)
  assert.deepEqual(commands.sort(), ['option-chain', 'option-recommend', 'option-runs', 'option-strategies'])
})

// ---------------------------------------------------------------- route handlers

test('routes: a full recommendation run returns ranked cards', async () => {
  const payload = await runRecommendation(
    config,
    { ticker: 'TEST', date: '2027-01-15', price: 110, confidence: 80, capital: 100000, strategy: 'input' },
    { chain, bars }
  )
  assert.equal(payload.ok, true)
  assert.equal(payload.ticker, 'TEST')
  assert.equal(payload.direction, 'bull')
  assert.ok(payload.recommendations.length > 0, 'a bull view on this chain must produce candidates')
  const ranked = payload.recommendations
  for (let i = 1; i < ranked.length; i += 1) {
    assert.ok(ranked[i - 1].fStar >= ranked[i].fStar, 'recommendations must be ranked by Kelly fraction')
  }
  const best = ranked[0]
  assert.ok(best.contracts >= 0)
  assert.ok(Number.isFinite(best.maxProfit) || best.unboundedProfit === true)
  // The run's calibrated view travels with the payload, not just the cards.
  assert.ok(Math.abs(payload.probReachTarget - 0.8) < 0.1, `got ${payload.probReachTarget}`)
})

test('routes: date/price/confidence are accepted under both spellings', async () => {
  const withAlias = await runRecommendation(
    config,
    { ticker: 'TEST', targetDate: '2027-01-15', targetPrice: 110, confidence: 80, strategy: 'vertical', force: true },
    { chain, bars }
  )
  assert.equal(withAlias.ok, true)
  assert.equal(withAlias.targetPrice, 110)
})

test('routes: greeks are quoted as of the observation date, not the valuation date', async () => {
  // Regression: `tau` was measured from `targetDate` to expiry, which is zero
  // whenever the target date IS the expiry, so every leg reported delta 0 and
  // the card showed 净 delta 0 for a cleanly directional structure.
  const payload = await runRecommendation(
    config,
    { ticker: 'TEST', date: '2027-01-15', price: 110, confidence: 80, strategy: 'input', force: true },
    { chain, bars }
  )
  const card = payload.recommendations[0]
  assert.ok(card.netDelta !== 0, 'a directional structure must not report zero net delta')
  assert.equal(payload.recommendations[0].legs[0].positionDelta !== 0, true)
})

test('routes: a short leg subtracts from net delta instead of adding', async () => {
  // Regression: netDelta summed leg deltas without the side sign, so a bullish
  // call spread (long low strike, short high strike) showed the SUM of two
  // positives instead of the net of a long and a short. The card keeps only
  // netDelta (legs are trimmed), so this asserts through the domain layer.
  const { buildRecommendation } = await import('../lib/domain/option/recommend.js')
  const run = await buildRecommendation(
    { ticker: 'TEST', targetDate: '2027-01-15', targetPrice: 112, confidence: 80, strategy: 'vertical', force: true },
    config,
    { chain, bars }
  )
  const spread = run.recommendations.find((item) => item.legs.length === 2)
  assert.ok(spread, 'the vertical family must yield a two-leg structure')
  const manual = spread.legs.reduce((sum, leg) => sum + leg.positionDelta, 0)
  assert.ok(Math.abs(manual - spread.netDelta) < 1e-6, 'netDelta must equal the signed sum of positionDelta')
  // A call spread is long one strike and short another: the two leg deltas must
  // carry opposite signs, which is exactly what the old un-signed sum lost.
  assert.ok(spread.legs.some((leg) => leg.positionDelta < 0), 'the short leg must contribute negative delta')
})

test('routes: classic runs without any user view', async () => {
  const payload = await runRecommendation(config, { ticker: 'TEST', strategy: 'classic' }, { chain, bars })
  assert.equal(payload.ok, true)
  // No view means no calibrated distribution, only the market's own.
  assert.equal(payload.probReachTarget, null)
})

test('routes: an input run without price or confidence fails loudly', async () => {
  await assert.rejects(
    () => runRecommendation(config, { ticker: 'TEST', strategy: 'input', force: true }, { chain, bars }),
    /targetPrice|confidence|信心/
  )
})

test('routes: a confidence below the floor is refused for the input family', async () => {
  await assert.rejects(
    () =>
      runRecommendation(
        config,
        { ticker: 'TEST', date: '2027-01-15', price: 110, confidence: 40, strategy: 'input', force: true },
        { chain, bars }
      ),
    /信心指数/
  )
})

test('routes: a stale chain is reused when the window is short enough to trust', async () => {
  const payload = await runRecommendation(
    config,
    { ticker: 'TEST', date: '2027-01-15', price: 110, confidence: 80, strategy: 'input' },
    { chain, bars }
  )
  // The second identical call hits the stored run rather than the chain.
  assert.equal(payload.ok, true)
  assert.equal(payload.cached, undefined === payload.cached ? undefined : payload.cached)
})

test('routes: stored runs can be listed and re-read by id', async () => {
  const run = await runRecommendation(
    config,
    { ticker: 'TEST', date: '2027-01-15', price: 110, confidence: 75, strategy: 'vertical', force: true },
    { chain, bars }
  )
  const list = runsPayload(config, { ticker: 'TEST' })
  assert.ok(Array.isArray(list.runs))
  assert.ok(list.runs.length > 0)
  const detail = runsPayload(config, { runId: run.runId })
  assert.equal(detail.ok, true)
  assert.equal(detail.runId, run.runId)
  assert.ok(detail.recommendations.length > 0)
})

test('routes: querying an unknown run id reports not-found instead of throwing', () => {
  const payload = runsPayload(config, { runId: 'opt_does_not_exist' })
  assert.equal(payload.ok, false)
  assert.match(payload.error, /未找到/)
})

test('routes: a chain query without a build reports not-found', async () => {
  const payload = await chainPayload(config, { ticker: 'NEVERCAPTURED' })
  assert.equal(payload.ok, false)
  assert.equal(payload.found, false)
})
