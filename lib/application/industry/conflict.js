/**
 * L2 industry-analysis: conflict detection.
 *
 * Pure functions over normalized module objects — no I/O, no config reads. A
 * conflict is what makes a discussion round worth its steps: one member
 * explicitly challenges another module, or the auditor's verification found a
 * contradiction. Without either, the council converges on the opening modules.
 * @module lib/application/industry/conflict
 */

/** Human label per conflict kind. */
export const CONFLICT_LABEL = { challenge: '论点质疑', verification: '审计矛盾' }

/** Find a member's display name inside the current module list. */
function targetName(list, target) {
  return list.find((verdict) => verdict.agentId === target)?.name ?? target
}

/**
 * Compare the council's modules and report every open conflict.
 * @param {Array<{agentId:string, name:string, challenges?:Array<{target:string, point:string}>,
 *   verification?:Array<{item:string, verdict:string, detail:string}>}>} verdicts
 * @returns {{conflicted:boolean, items:Array<any>, speakers:string[]}}
 */
export function detectIndustryConflicts(verdicts) {
  const list = (verdicts ?? []).filter(Boolean)
  const known = new Set(list.map((verdict) => verdict.agentId))
  const items = []
  const weight = new Map()
  const bump = (agentId) => weight.set(agentId, (weight.get(agentId) ?? 0) + 1)

  for (const verdict of list) {
    for (const challenge of verdict.challenges ?? []) {
      const target = String(challenge?.target ?? '').trim().toLowerCase()
      if (!target || target === verdict.agentId || !known.has(target)) continue
      items.push({
        kind: 'challenge',
        kindLabel: CONFLICT_LABEL.challenge,
        agents: [verdict.agentId, target],
        detail:
          (verdict.name ?? verdict.agentId) + ' 质疑 ' + targetName(list, target) + '：' +
          String(challenge.point ?? '')
      })
      bump(verdict.agentId)
      bump(target)
    }
    for (const check of verdict.verification ?? []) {
      if (check?.verdict !== 'conflict') continue
      items.push({
        kind: 'verification',
        kindLabel: CONFLICT_LABEL.verification,
        agents: [verdict.agentId],
        detail:
          (verdict.name ?? verdict.agentId) + ' 核验未通过：' + check.item +
          (check.detail ? ' — ' + check.detail : '')
      })
      bump(verdict.agentId)
    }
  }

  // Speakers: the agents named by the most conflicts first, then everyone else
  // in their original order, so a round stays bounded but a bystander can still
  // be pulled in when the conflict list is thin.
  const involved = [...weight.keys()].sort((a, b) => (weight.get(b) ?? 0) - (weight.get(a) ?? 0))
  const rest = list.map((verdict) => verdict.agentId).filter((agentId) => !weight.has(agentId))
  return { conflicted: items.length > 0, items, speakers: [...involved, ...rest] }
}
