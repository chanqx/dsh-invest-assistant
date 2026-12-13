/**
 * Option recommendation strategies (L3 domain, pure): seven parallel families
 * that each turn the screened contract pool into candidate combinations.
 *
 * The families are peers, not stages. `input` needs the user's own price and
 * confidence, the volatility families need only the chain, and `classic` is an
 * orchestrator that picks among the others. They all share one output shape so
 * that `recommend.js` can score every candidate on the same Kelly scale and put
 * them in one table — that comparability is the point of the design, and it is
 * why no template here prices or sizes anything itself.
 *
 * A candidate is a recipe, not a valuation:
 *   { family, template, name, legs: [{ leg, side, quantity }], note }
 * @module lib/domain/option/strategies
 */
import {
  multiplierOfLegs,
  nearestCommonStrike,
  nearestDelta,
  nearestStrike,
  strikeLadder,
  strikeOffset
} from './strikes.js'

/** @typedef {import('./strikes.js').PoolLeg} PoolLeg */

/**
 * @typedef {Object} Candidate
 * @property {string} family strategy family id
 * @property {string} template template id inside the family
 * @property {string} name display name
 * @property {{leg:PoolLeg, side:1|-1, quantity:number}[]} legs
 * @property {string} [note] why this combination fits the view
 */

/**
 * @typedef {Object} StrategyContext
 * @property {number} spot current underlying price
 * @property {PoolLeg[]} pool screened contracts for the chosen expiry
 * @property {string} [targetDate]
 * @property {number|null} [targetPrice]
 * @property {number|null} [confidence]
 * @property {number|null} [sigma] market vol used for the distribution
 * @property {number|null} [hv] realized vol, for the IV/HV comparison
 * @property {number|null} [ivHvRatio]
 * @property {'bull'|'bear'|'flat'|null} [direction] view direction when known
 * @property {string|null} [trendDirection] direction implied by recent volume/price
 * @property {any} [settings] `config.option` block
 */

/** @param {any} value */
function num(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Build one candidate, dropping it when a leg is missing.
 * @param {string} family @param {string} template @param {string} name
 * @param {{leg:PoolLeg|null, side:1|-1, quantity?:number}[]} entries
 * @param {string} [note]
 * @returns {Candidate|null}
 */
function candidate(family, template, name, entries, note) {
  if (!entries.length || entries.some((entry) => !entry.leg)) return null
  const seen = new Set()
  for (const entry of entries) {
    // One contract may not appear twice on the same side of a structure.
    const key = `${entry.leg.optionCode}:${entry.side}`
    if (seen.has(key)) return null
    seen.add(key)
  }
  const legs = entries.map((entry) => ({
    leg: entry.leg,
    side: entry.side,
    quantity: Math.max(1, Math.floor(num(entry.quantity) ?? 1))
  }))
  return { family, template, name, legs, note: note ?? '' }
}

/**
 * Median distance between adjacent strikes, i.e. the width of one rung on this
 * underlying's ladder. Butterflies and condor wings are specified as a percentage
 * of spot, so the templates need this to convert one into the other.
 * @param {PoolLeg[]} pool
 */
export function ladderStep(pool) {
  const ladder = strikeLadder(pool)
  if (ladder.length < 2) return null
  const gaps = []
  for (let i = 1; i < ladder.length; i += 1) gaps.push(ladder[i] - ladder[i - 1])
  gaps.sort((a, b) => a - b)
  const middle = Math.floor(gaps.length / 2)
  const step = gaps.length % 2 === 1 ? gaps[middle] : (gaps[middle - 1] + gaps[middle]) / 2
  return step > 0 ? step : null
}

/**
 * Convert a percentage-of-spot width into ladder rungs.
 * @param {StrategyContext} ctx @param {number} pct
 */
function rungsForPct(ctx, pct) {
  const step = ladderStep(ctx.pool)
  const s = num(ctx.spot)
  if (!step || !(s > 0)) return 1
  return Math.max(1, Math.round((s * (num(pct) ?? 0)) / 100 / step))
}

/**
 * Pick a short leg and its protective wing on one side of the condor.
 *
 * The delta-closest strike is not always usable: on a chain that stops a few rungs
 * out of the money, the inside-most strike has no wing beyond it and the structure
 * cannot be built. Walking inward from the target delta finds the first strike that
 * actually has room, which is why this returns `null` only when the ladder is too
 * short to hold any spread at all.
 *
 * @param {PoolLeg[]} pool
 * @param {'CALL'|'PUT'} type
 * @param {number} targetDelta
 * @param {number} rungs wing width in ladder rungs
 * @param {'up'|'down'} direction which way the wing sits
 * @param {number} [maxAttempts]
 * @returns {{short:PoolLeg, wing:PoolLeg}|null}
 */
function spreadSide(pool, type, targetDelta, rungs, direction, maxAttempts = 6) {
  const side = pool
    .filter((leg) => leg.type === type)
    .sort((a, b) => Math.abs((a.delta ?? 0.5) - targetDelta) - Math.abs((b.delta ?? 0.5) - targetDelta))
  for (const short of side.slice(0, maxAttempts)) {
    const wing = strikeOffset(pool, type, short.strike, rungs, direction)
    if (wing) return { short, wing }
  }
  return null
}

/** Debit vertical spreads in the bullish direction: buy the lower call, sell the higher. @param {StrategyContext} ctx */
function bullCallSpreads(ctx) {
  const widths = Array.isArray(ctx.settings?.strategies?.vertical?.widthTiers)
    ? ctx.settings.strategies.vertical.widthTiers
    : [1, 2, 3]
  const anchor = nearestDelta(ctx.pool, 'CALL', num(ctx.settings?.strategies?.vertical?.shortDelta) ?? 0.5)
  if (!anchor) return []
  const out = []
  for (const width of widths) {
    const short = strikeOffset(ctx.pool, 'CALL', anchor.strike, width, 'up')
    const built = candidate(
      'vertical',
      `bull_call_${width}`,
      `牛市看涨价差（买 ${anchor.strike} / 卖 ${short?.strike ?? '?'} Call）`,
      [{ leg: anchor, side: 1 }, { leg: short, side: -1 }],
      '看涨且想用有限成本换取封顶收益'
    )
    if (built) out.push(built)
  }
  return out
}

/** Debit vertical spreads in the bearish direction: buy the higher put, sell the lower. @param {StrategyContext} ctx */
function bearPutSpreads(ctx) {
  const widths = Array.isArray(ctx.settings?.strategies?.vertical?.widthTiers)
    ? ctx.settings.strategies.vertical.widthTiers
    : [1, 2, 3]
  const anchor = nearestDelta(ctx.pool, 'PUT', num(ctx.settings?.strategies?.vertical?.shortDelta) ?? 0.5)
  if (!anchor) return []
  const out = []
  for (const width of widths) {
    const short = strikeOffset(ctx.pool, 'PUT', anchor.strike, width, 'down')
    const built = candidate(
      'vertical',
      `bear_put_${width}`,
      `熊市看跌价差（买 ${anchor.strike} / 卖 ${short?.strike ?? '?'} Put）`,
      [{ leg: anchor, side: 1 }, { leg: short, side: -1 }],
      '看跌且想用有限成本换取封顶收益'
    )
    if (built) out.push(built)
  }
  return out
}

/**
 * Credit verticals. Same strikes as the debit versions but sold, so the structure
 * collects premium and profits when the view merely fails to materialise. Risk is
 * still bounded by the long wing, which is what the global no-naked-short rule
 * requires.
 * @param {StrategyContext} ctx
 */
function creditSpreads(ctx) {
  const widths = Array.isArray(ctx.settings?.strategies?.vertical?.widthTiers)
    ? ctx.settings.strategies.vertical.widthTiers
    : [1, 2, 3]
  const out = []
  const shortDelta = num(ctx.settings?.strategies?.vertical?.creditDelta) ?? 0.3
  const bullPut = nearestDelta(ctx.pool, 'PUT', shortDelta)
  const bearCall = nearestDelta(ctx.pool, 'CALL', shortDelta)
  for (const width of widths) {
    if (bullPut) {
      const wing = strikeOffset(ctx.pool, 'PUT', bullPut.strike, width, 'down')
      const built = candidate(
        'vertical',
        `bull_put_${width}`,
        `牛市看跌价差（卖 ${bullPut.strike} / 买 ${wing?.strike ?? '?'} Put）`,
        [{ leg: bullPut, side: -1 }, { leg: wing, side: 1 }],
        '温和看涨或看不跌，赚取时间价值'
      )
      if (built) out.push(built)
    }
    if (bearCall) {
      const wing = strikeOffset(ctx.pool, 'CALL', bearCall.strike, width, 'up')
      const built = candidate(
        'vertical',
        `bear_call_${width}`,
        `熊市看涨价差（卖 ${bearCall.strike} / 买 ${wing?.strike ?? '?'} Call）`,
        [{ leg: bearCall, side: -1 }, { leg: wing, side: 1 }],
        '温和看跌或看不涨，赚取时间价值'
      )
      if (built) out.push(built)
    }
  }
  return out
}

/**
 * Family `input`: the user supplied a target price and a confidence score, so the
 * candidates are the moneyness tiers around that view plus the directional spread.
 * Deeper analysis of the same view lives in the other families rather than being
 * duplicated here.
 * @param {StrategyContext} ctx
 * @returns {Candidate[]}
 */
export function buildInputCandidates(ctx) {
  const direction = ctx.direction ?? null
  if (!direction || direction === 'flat') return []
  const tiers = Array.isArray(ctx.settings?.strategies?.input?.deltaTiers)
    ? ctx.settings.strategies.input.deltaTiers
    : [0.3, 0.5, 0.7]
  const type = direction === 'bull' ? 'CALL' : 'PUT'
  const out = []
  for (const tier of tiers) {
    const leg = nearestDelta(ctx.pool, type, tier)
    const built = candidate(
      'input',
      `single_${type.toLowerCase()}_${tier}`,
      `单腿买入 ${leg?.strike ?? '?'} ${type}（delta≈${tier}）`,
      [{ leg, side: 1 }],
      direction === 'bull' ? '目标价看涨，直接买入看涨期权' : '目标价看跌，直接买入看跌期权'
    )
    if (built) out.push(built)
  }
  out.push(...(direction === 'bull' ? bullCallSpreads(ctx) : bearPutSpreads(ctx)))
  return out
}

/**
 * Family `vertical`: bounded-risk directional spreads. Without a user price the
 * direction comes from recent volume/price behaviour, which is a weaker signal
 * and is reported as such.
 *
 * Both credit and debit structures are offered for a directional view: a bull call
 * spread and a bull put spread express the same opinion with opposite cash flows
 * and different risk shapes, and which one is better is exactly what the Kelly
 * score is for.
 * @param {StrategyContext} ctx
 * @returns {Candidate[]}
 */
export function buildVerticalCandidates(ctx) {
  const direction = ctx.direction ?? ctx.trendDirection ?? null
  const out = []
  if (direction === 'bull') out.push(...bullCallSpreads(ctx))
  else if (direction === 'bear') out.push(...bearPutSpreads(ctx))
  // Credit spreads survive both cases: they are the "price the risk" alternative
  // to the debit version of the same view.
  const credits = creditSpreads(ctx)
  if (direction === 'bull') out.push(...credits.filter((item) => item.template.startsWith('bull_put')))
  else if (direction === 'bear') out.push(...credits.filter((item) => item.template.startsWith('bear_call')))
  else out.push(...credits.filter((item) => item.template.startsWith('bull_put')))
  return out
}

/**
 * Family `straddle`: buy the at-the-money call and put on the same strike. A short
 * straddle would have unbounded risk and is never generated.
 *
 * The strike must exist on both ladders — see `nearestCommonStrike`. Pairing the
 * nearest call with the nearest put *to that call* produced a two-strike position
 * (91C + 87P on PDD) that was then scored as if it were a straddle.
 *
 * @param {StrategyContext} ctx
 * @returns {Candidate[]}
 */
export function buildStraddleCandidates(ctx) {
  const strike = nearestCommonStrike(ctx.pool, ctx.targetPrice ?? ctx.spot)
  if (strike === null) return []
  const call = nearestStrike(ctx.pool, 'CALL', strike)
  const put = nearestStrike(ctx.pool, 'PUT', strike)
  const built = candidate(
    'straddle',
    'long_straddle',
    `买入跨式（${strike} Call + Put）`,
    [{ leg: call, side: 1 }, { leg: put, side: 1 }],
    '预期大幅波动但方向不明，付出双向权利金'
  )
  return built ? [built] : []
}

/**
 * Family `strangle`: the same volatility bet with cheaper, further-out strikes.
 * @param {StrategyContext} ctx
 * @returns {Candidate[]}
 */
export function buildStrangleCandidates(ctx) {
  const callDelta = num(ctx.settings?.strategies?.strangle?.callDelta) ?? 0.3
  const putDelta = num(ctx.settings?.strategies?.strangle?.putDelta) ?? 0.3
  const call = nearestDelta(ctx.pool, 'CALL', callDelta)
  const put = nearestDelta(ctx.pool, 'PUT', putDelta)
  const built = candidate(
    'strangle',
    'long_strangle',
    `买入宽跨式（${put?.strike ?? '?'} Put + ${call?.strike ?? '?'} Call）`,
    [{ leg: put, side: 1 }, { leg: call, side: 1 }],
    '预期大幅波动且愿意接受更高行权门槛，成本低于跨式'
  )
  return built ? [built] : []
}

/**
 * Family `iron_condor`: sell an out-of-the-money put and call, buy cheaper wings
 * beyond them. Equal wing width on both sides, which is the standard construction
 * and keeps the max loss symmetric.
 * @param {StrategyContext} ctx
 * @returns {Candidate[]}
 */
export function buildIronCondorCandidates(ctx) {
  const shortDelta = num(ctx.settings?.strategies?.iron_condor?.shortDelta) ?? 0.25
  const rungs = rungsForPct(ctx, num(ctx.settings?.strategies?.iron_condor?.wingWidthPct) ?? 2)
  const putSide = spreadSide(ctx.pool, 'PUT', shortDelta, rungs, 'down')
  const callSide = spreadSide(ctx.pool, 'CALL', shortDelta, rungs, 'up')
  if (!putSide || !callSide) return []
  const built = candidate(
    'iron_condor',
    'iron_condor',
    `铁鹰式（卖 ${putSide.short.strike}P / 买 ${putSide.wing.strike}P / 卖 ${callSide.short.strike}C / 买 ${callSide.wing.strike}C）`,
    [
      { leg: putSide.short, side: -1 },
      { leg: putSide.wing, side: 1 },
      { leg: callSide.short, side: -1 },
      { leg: callSide.wing, side: 1 }
    ],
    '预期区间震荡且隐含波动率偏高，赚取波动率回落'
  )
  return built ? [built] : []
}

/**
 * Family `butterfly`: long the wings, short two bodies at the centre. The centre
 * is the user's target price when there is one, otherwise the money.
 *
 * All three legs are the same option type — a butterfly is one option structure,
 * not a put wing bolted onto a call body. Calls are used because they are the
 * convention and are liquid across the whole ladder; the payoff is identical to
 * the put version at any price.
 * @param {StrategyContext} ctx
 * @returns {Candidate[]}
 */
export function buildButterflyCandidates(ctx) {
  const anchorPrice = num(ctx.targetPrice) ?? num(ctx.spot)
  const body = nearestStrike(ctx.pool, 'CALL', anchorPrice)
  if (!body) return []
  const rungs = rungsForPct(ctx, num(ctx.settings?.strategies?.butterfly?.wingWidthPct) ?? 3)
  const lower = strikeOffset(ctx.pool, 'CALL', body.strike, rungs, 'down')
  const upper = strikeOffset(ctx.pool, 'CALL', body.strike, rungs, 'up')
  const built = candidate(
    'butterfly',
    'long_butterfly',
    `买入蝶式（${lower?.strike ?? '?'} / ${body.strike} / ${upper?.strike ?? '?'} Call）`,
    [
      { leg: lower, side: 1 },
      { leg: body, side: -1, quantity: 2 },
      { leg: upper, side: 1 }
    ],
    '预期到期价格落在中心行权价附近，成本低、收益封顶'
  )
  return built ? [built] : []
}

/**
 * Families that read the volatility environment rather than a price view.
 * @type {Record<string, (ctx:StrategyContext)=>Candidate[]>}
 */
export const VOLATILITY_FAMILIES = {
  straddle: buildStraddleCandidates,
  strangle: buildStrangleCandidates,
  iron_condor: buildIronCondorCandidates,
  butterfly: buildButterflyCandidates
}

/**
 * Family `classic`: choose the structure instead of assuming one.
 *
 * Volatility is the axis, not direction: when options are cheap against realized
 * vol the edge is in owning them (`straddle` / `strangle`); when they are rich it
 * is in selling bounded structures (`iron_condor` / `butterfly`). In between,
 * nothing is structurally cheap, so it falls back to a directional spread — and
 * with no directional evidence either, it emits both credit sides and lets Kelly
 * rank them.
 *
 * @param {StrategyContext} ctx
 * @returns {Candidate[]}
 */
export function buildClassicCandidates(ctx) {
  const cheap = num(ctx.settings?.recommend?.ivCheapRatio) ?? 0.9
  const rich = num(ctx.settings?.recommend?.ivRichRatio) ?? 1.1
  const allowed = Array.isArray(ctx.settings?.strategies?.classic?.families)
    ? ctx.settings.strategies.classic.families
    : ['vertical', 'straddle', 'strangle', 'iron_condor', 'butterfly']
  const run = (family) => {
    if (!allowed.includes(family)) return []
    if (family === 'vertical') return buildVerticalCandidates(ctx)
    const builder = VOLATILITY_FAMILIES[family]
    return builder ? builder(ctx) : []
  }
  const ratio = num(ctx.ivHvRatio)
  if (ratio === null) {
    // Without a realized-vol reference there is no "cheap" or "rich": stay
    // directionless and offer both credit sides.
    return [...run('vertical')]
  }
  if (ratio < cheap) return [...run('straddle'), ...run('strangle')]
  if (ratio > rich) return [...run('iron_condor'), ...run('butterfly')]
  return run('vertical')
}

/**
 * Strategy registry. `requiresInput` drives validation in the facade: the `input`
 * family cannot run without a target price and a confidence score, everything else
 * can.
 * @type {Record<string, Object>}
 */
export const OPTION_STRATEGIES = {
  input: {
    id: 'input',
    name: '用户观点推荐',
    description: '基于用户给定的目标日 / 目标价 / 信心分，用凯利公式挑选最优单腿与方向性价差',
    requiresInput: true,
    buildCandidates: buildInputCandidates
  },
  vertical: {
    id: 'vertical',
    name: '垂直价差',
    description: '牛市看涨价差、熊市看跌价差与两种信用价差，博方向但风险有界',
    requiresInput: false,
    buildCandidates: buildVerticalCandidates
  },
  straddle: {
    id: 'straddle',
    name: '跨式',
    description: '同价买入 Call + Put，博大幅波动、方向中性',
    requiresInput: false,
    buildCandidates: buildStraddleCandidates
  },
  strangle: {
    id: 'strangle',
    name: '宽跨式',
    description: '虚值买入 Call + Put，成本更低、需要更大幅度的波动',
    requiresInput: false,
    buildCandidates: buildStrangleCandidates
  },
  iron_condor: {
    id: 'iron_condor',
    name: '铁鹰式',
    description: '卖出两侧虚值并买入更虚的翼部，博区间震荡与波动率回落',
    requiresInput: false,
    buildCandidates: buildIronCondorCandidates
  },
  butterfly: {
    id: 'butterfly',
    name: '蝶式',
    description: '买两端、卖两倍中心，博价格落在中心行权价附近',
    requiresInput: false,
    buildCandidates: buildButterflyCandidates
  },
  classic: {
    id: 'classic',
    name: '经典策略编排',
    description: '按 IV/HV 环境在买方波动率族、卖方有界族与方向性价差之间自动挑选',
    requiresInput: false,
    buildCandidates: buildClassicCandidates
  }
}

/** All known strategy ids. */
export const OPTION_STRATEGY_IDS = Object.keys(OPTION_STRATEGIES)

/**
 * Catalog rows for the facade / Markdown (no functions leak out).
 * @param {any} [settings] `config.option`
 */
export function listStrategies(settings = {}) {
  return OPTION_STRATEGY_IDS.map((id) => {
    const entry = OPTION_STRATEGIES[id]
    const config = settings?.strategies?.[id] ?? {}
    return {
      id: entry.id,
      name: entry.name,
      description: entry.description,
      requiresInput: entry.requiresInput,
      enabled: config.enabled !== false,
      params: { ...config }
    }
  })
}

/**
 * Structural signature of a candidate: its legs and their sides, nothing else.
 * Two families can legitimately build the same structure (a bull call spread is
 * both an `input` template and a `vertical` one), and a ranking table that lists
 * it twice is worse than useless.
 * @param {Candidate} item
 */
export function candidateSignature(item) {
  return (item?.legs ?? [])
    .map((entry) => `${entry.side > 0 ? '+' : '-'}${entry.quantity}${entry.leg.optionCode}`)
    .sort()
    .join('|')
}

/**
 * Run one family (or every family for `all`) against the pool.
 *
 * Disabled families return no candidates instead of throwing: a config switch
 * should remove a strategy from the table, not break the run. An unknown id is a
 * caller error and does throw.
 *
 * For `all`, structurally identical candidates are merged: the legs are scored
 * once and every family that proposed them is recorded in `families`, so the
 * report can show that the same structure came up under two different labels.
 *
 * @param {string} id strategy id or `all`
 * @param {StrategyContext} ctx
 * @returns {{candidates:Candidate[], families:string[], skipped:{family:string, reason:string}[]}}
 */
export function runStrategies(id, ctx) {
  const requested = String(id ?? 'input').toLowerCase()
  const ids = requested === 'all' ? OPTION_STRATEGY_IDS : [requested]
  const merged = new Map()
  const candidates = []
  const families = []
  const skipped = []
  for (const familyId of ids) {
    const entry = OPTION_STRATEGIES[familyId]
    if (!entry) throw new Error(`unknown option strategy: ${familyId}`)
    if (ctx.settings?.strategies?.[familyId]?.enabled === false) {
      skipped.push({ family: familyId, reason: '该策略已在配置中停用' })
      continue
    }
    let built = []
    try {
      built = entry.buildCandidates(ctx) ?? []
    } catch (error) {
      skipped.push({ family: familyId, reason: `生成候选失败：${error?.message ?? error}` })
      continue
    }
    if (!built.length) {
      skipped.push({ family: familyId, reason: '当前合约池无法拼出该策略的完整组合' })
      continue
    }
    families.push(familyId)
    for (const item of built) {
      const signature = candidateSignature(item)
      const existing = merged.get(signature)
      if (existing) {
        if (!existing.families.includes(familyId)) existing.families.push(familyId)
        continue
      }
      const record = { ...item, families: [familyId] }
      merged.set(signature, record)
      candidates.push(record)
    }
  }
  return { candidates, families, skipped }
}

/**
 * Contract multiplier of a candidate, re-exported so callers do not need to reach
 * into `strikes.js` for it.
 * @param {Candidate} item
 */
export function candidateMultiplier(item) {
  return multiplierOfLegs((item?.legs ?? []).map((entry) => entry.leg))
}

/**
 * Legs of one candidate as plain portfolio legs (the shape `payoff.js` prices).
 * @param {Candidate} item
 */
export function candidateLegs(item) {
  return (item?.legs ?? []).map((entry) => ({
    optionCode: entry.leg.optionCode,
    type: entry.leg.type,
    strike: entry.leg.strike,
    side: entry.side,
    quantity: entry.quantity,
    price: entry.leg.price,
    sigma: entry.leg.sigma ?? undefined,
    expiry: entry.leg.expiry ?? undefined
  }))
}

/**
 * Distinct option codes of a candidate, for reporting and for counting how many
 * contract-level quotes a run depends on.
 * @param {Candidate} item
 */
export function candidateCodes(item) {
  return [...new Set((item?.legs ?? []).map((entry) => entry.leg.optionCode))]
}

/**
 * Open interest / volume floor actually available on a candidate: the tightest leg.
 * @param {Candidate} item
 */
export function candidateLiquidity(item) {
  const legs = (item?.legs ?? []).map((entry) => entry.leg)
  if (!legs.length) return { volume: 0, openInterest: 0, worstSpreadPct: null }
  return {
    volume: Math.min(...legs.map((leg) => num(leg.volume) ?? 0)),
    openInterest: Math.min(...legs.map((leg) => num(leg.openInterest) ?? 0)),
    worstSpreadPct: legs.reduce((worst, leg) => {
      const value = num(leg.spreadPct)
      if (value === null) return worst
      return worst === null ? value : Math.max(worst, value)
    }, null)
  }
}

/** Types present in a candidate, used to describe its shape in the report. @param {Candidate} item */
export function candidateShape(item) {
  const legs = item?.legs ?? []
  const calls = legs.filter((entry) => entry.leg.type === 'CALL').length
  return { legCount: legs.length, calls, puts: legs.length - calls }
}
