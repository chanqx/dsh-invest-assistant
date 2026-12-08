/**
 * L2 stock-diagnosis: role roster.
 *
 * The roster is content, not code: config/diagnosis.json owns the ids, names,
 * focus labels, personas and optional scorecard dimensions, so a user can reword
 * an advisor or add one without touching the plugin. This module only validates
 * and defaults what it reads.
 * @module lib/application/diagnosis/roles
 */

/** Fallback roster used only when the config file is missing entirely. */
const FALLBACK = [
  { id: 'fundamental', name: '基本面分析师', kind: 'analyst', focus: '财务数据', persona: '你是一名严谨的基本面分析师。' },
  { id: 'technical', name: '技术分析师', kind: 'analyst', focus: '交易策略与量价', persona: '你是一名只相信价格与成交量的技术分析师。' },
  { id: 'industry', name: '行业专家', kind: 'analyst', focus: '行业格局与 TAM', persona: '你是一名产业研究专家。' }
]

/**
 * Normalize a role's optional scorecard dimensions.
 *
 * A role may declare structured dimensions (id / name / hint). Declaring them is
 * what turns a verdict from a single action into an itemised assessment: the
 * prompt builder asks for one score per declared id, and the report renders them
 * as a table. A role without dimensions keeps the plain verdict shape.
 * @param {any} value config entry's `dimensions`
 * @returns {Array<{id:string, name:string, hint:string}>}
 */
function resolveDimensions(value) {
  if (!Array.isArray(value)) return []
  const dimensions = []
  const seen = new Set()
  for (const entry of value) {
    const id = String(entry?.id ?? '').trim().toLowerCase()
    if (!id || seen.has(id)) continue
    seen.add(id)
    dimensions.push({
      id,
      name: String(entry?.name ?? id),
      hint: String(entry?.hint ?? '')
    })
  }
  return dimensions
}

/**
 * Resolve the effective roster.
 * @param {any} config runtime config (config.diagnosis.roles)
 * @param {{only?:string[], exclude?:string[]}} [options]
 * @returns {Array<{id:string, name:string, kind:string, focus:string, persona:string,
 *   dimensions:Array<{id:string, name:string, hint:string}>}>}
 */
export function resolveRoles(config, options = {}) {
  const configured = config?.diagnosis?.roles
  const raw = Array.isArray(configured) && configured.length > 0 ? configured : FALLBACK
  const only = new Set((options.only ?? []).map((id) => String(id).toLowerCase()))
  const exclude = new Set((options.exclude ?? []).map((id) => String(id).toLowerCase()))
  const seen = new Set()
  const roles = []
  for (const entry of raw) {
    const id = String(entry?.id ?? '').trim().toLowerCase()
    if (!id || seen.has(id)) continue
    if (only.size > 0 && !only.has(id)) continue
    if (exclude.has(id)) continue
    seen.add(id)
    roles.push({
      id,
      name: String(entry.name ?? id),
      kind: String(entry.kind ?? 'analyst'),
      focus: String(entry.focus ?? ''),
      persona: String(entry.persona ?? ''),
      dimensions: resolveDimensions(entry.dimensions)
    })
  }
  return roles
}

/** Look one role up by id. @param {any} config @param {string} id */
export function findRole(config, id) {
  const wanted = String(id ?? '').toLowerCase()
  return resolveRoles(config).find((role) => role.id === wanted) ?? null
}
