/**
 * L2 stock-diagnosis: conflict detection.
 *
 * Pure functions over normalized agent verdicts — no I/O, no config reads beyond
 * the thresholds the caller passes in. A conflict is what makes the council
 * worth running: either the agents disagree on direction, or they agree on
 * direction but not on conviction, or one agent explicitly challenges another.
 * @module lib/application/diagnosis/conflict
 */

/** The three directions a verdict can take. */
export const STANCES = ['bullish', 'neutral', 'bearish']

/** Human label per direction (user-facing text stays Chinese). */
export const STANCE_LABEL = { bullish: '看多', neutral: '中性', bearish: '看空' }

/** Human label per conflict kind. */
export const CONFLICT_LABEL = { direction: '方向分歧', confidence: '置信度差异', challenge: '论点质疑' }

/** Action -> direction. reduce and sell are both bearish. */
export const ACTION_STANCE = {
  buy: 'bullish',
  add: 'bullish',
  hold: 'neutral',
  reduce: 'bearish',
  sell: 'bearish'
}

/** Direction of an action; unknown actions read as neutral. */
export function stanceOf(action) {
  return ACTION_STANCE[String(action ?? '').toLowerCase()] ?? 'neutral'
}

/**
 * Compare the council's verdicts and report every conflict found.
 *
 * @param {Array<{agentId:string, name:string, action:string, confidence:number,
 *   challenges?:Array<{target:string, point:string}>}>} verdicts
 * @param {{confidenceGap?:number}} [options]
 * @returns {{conflicted:boolean, items:Array<any>, stanceCounts:Record<string,number>, speakers:string[]}}
 */
export function detectConflicts(verdicts, options = {}) {
  const gap = Number(options.confidenceGap ?? 30)
  const list = Array.isArray(verdicts) ? verdicts.filter(Boolean) : []
  const items = []
  const stanceCounts = { bullish: 0, neutral: 0, bearish: 0 }
  const byStance = new Map()
  for (const verdict of list) {
    const stance = stanceOf(verdict.action)
    verdict.stance = stance
    stanceCounts[stance] += 1
    if (!byStance.has(stance)) byStance.set(stance, [])
    byStance.get(stance).push(verdict)
  }

  // 1. Direction split: more than one direction present.
  const directions = STANCES.filter((stance) => stanceCounts[stance] > 0)
  if (directions.length > 1) {
    items.push({
      kind: 'direction',
      kindLabel: CONFLICT_LABEL.direction,
      agents: list.map((verdict) => verdict.agentId),
      detail:
        '建议方向分裂：' +
        directions.map((stance) => STANCE_LABEL[stance] + ' ' + stanceCounts[stance] + ' 人').join('、')
    })
  }

  // 2. Conviction gap inside one direction.
  for (const [stance, group] of byStance) {
    if (group.length < 2) continue
    const sorted = [...group].sort((a, b) => Number(a.confidence ?? 0) - Number(b.confidence ?? 0))
    const low = sorted[0]
    const high = sorted[sorted.length - 1]
    const spread = Number(high.confidence ?? 0) - Number(low.confidence ?? 0)
    if (spread >= gap) {
      items.push({
        kind: 'confidence',
        kindLabel: CONFLICT_LABEL.confidence,
        stance,
        agents: [low.agentId, high.agentId],
        spread,
        detail:
          '同为' + STANCE_LABEL[stance] + '但置信度相差 ' + spread + ' 分：' +
          (low.name ?? low.agentId) + ' ' + Number(low.confidence ?? 0) + ' vs ' +
          (high.name ?? high.agentId) + ' ' + Number(high.confidence ?? 0)
      })
    }
  }

  // 3. Explicit challenge: one agent naming another's argument.
  const known = new Set(list.map((verdict) => verdict.agentId))
  for (const verdict of list) {
    for (const challenge of verdict.challenges ?? []) {
      const target = String(challenge?.target ?? '')
      if (!target || target === verdict.agentId || !known.has(target)) continue
      items.push({
        kind: 'challenge',
        kindLabel: CONFLICT_LABEL.challenge,
        agents: [verdict.agentId, target],
        detail:
          (verdict.name ?? verdict.agentId) + ' 质疑 ' + (targetName(list, target) ?? target) + '：' +
          String(challenge.point ?? '')
      })
    }
  }

  return { conflicted: items.length > 0, items, stanceCounts, speakers: speakerOrder(items, list) }
}

function targetName(list, target) {
  return list.find((verdict) => verdict.agentId === target)?.name ?? null
}

/**
 * Pick discussion speakers: the agents named by the most conflicts first, then
 * everyone else in their original order, so a round stays bounded but a
 * bystander can still be pulled in when the conflict list is thin.
 */
function speakerOrder(items, list) {
  const weight = new Map()
  for (const item of items) {
    for (const agentId of item.agents ?? []) weight.set(agentId, (weight.get(agentId) ?? 0) + 1)
  }
  const involved = [...weight.keys()].sort((a, b) => (weight.get(b) ?? 0) - (weight.get(a) ?? 0))
  const rest = list.map((verdict) => verdict.agentId).filter((agentId) => !weight.has(agentId))
  return [...involved, ...rest]
}
