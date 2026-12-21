/**
 * L2 industry-analysis: role roster.
 *
 * The five roles are the fixed division of labour of an industry report:
 * market size (industry expert), competitive advantage (Buffett lens), profit
 * (industry + financials), company (peer comparison) and auditor. The roster is
 * content, not code: `config/industry/industry.json` owns the ids, names, focus labels
 * and persona references, so a user can reword a role without touching the
 * plugin. This module only validates and defaults what it reads.
 * @module lib/application/industry/roles
 */
import fs from 'node:fs'
import path from 'node:path'
import { stripBom } from '../../infra/base/util.js'
import { splitPersonaDimensions } from '../diagnosis/roles.js'

/** Fallback roster used only when the config file is missing entirely. */
const FALLBACK = [
  {
    id: 'market',
    name: '市场体量分析师',
    kind: 'analyst',
    focus: '行业边界、市场空间与渗透阶段',
    persona: '你是一名产业研究专家：界定行业边界与口径，用自上而下与自下而上双轨测算市场空间（TAM/SAM/SOM），判断渗透阶段、量价分解与增长来源。'
  },
  {
    id: 'moat',
    name: '竞争优势分析师',
    kind: 'analyst',
    focus: '五力、护城河与资本配置',
    persona: '你以巴菲特的框架分析行业结构与公司护城河：五力判断行业超额利润由谁瓜分，护城河来源与宽度判断公司能否长期多拿一份。'
  },
  {
    id: 'profit',
    name: '利润分析师',
    kind: 'analyst',
    focus: '利润函数、杜邦拆解与利润质量',
    persona: '你是行业+财务利润分析专家：拆解行业利润函数与利润池，用杜邦五因子与利润桥量化利润变动，校验利润含金量（OCF/NI、FCF 转化、资本强度）。'
  },
  {
    id: 'company',
    name: '个股分析师',
    kind: 'analyst',
    focus: '对标公司横向对比',
    persona: '你是个股分析专家：逐一对比对标公司的业务形态、盈利能力、资产负债与估值，识别相对优势与风险，不预测短期股价。'
  },
  {
    id: 'auditor',
    name: '审计师',
    kind: 'auditor',
    focus: '数据口径、来源核验与缺口清单',
    persona: '你是一名独立审计师：逐模块核验数字、口径与来源，标注 verified / conflict / missing，并产出数据缺口清单。'
  }
]

/**
 * Directories a `personaFile` may point into, highest priority first.
 * @param {any} config runtime config
 * @returns {string[]}
 */
function personaRoots(config) {
  const roots = []
  const userConfig = config?.paths?.userConfig
  if (userConfig) roots.push(path.resolve(userConfig))
  if (config?.packageRoot) roots.push(path.resolve(config.packageRoot, 'config'))
  return roots
}

/**
 * Read a role persona from a Markdown file, never escaping the config roots.
 * A missing file is reported, never thrown — one bad reference must not take
 * the whole council down.
 * @param {any} config runtime config
 * @param {string} reference `personaFile` value, e.g. `industry/personas/moat.md` (shared ones live under `diagnosis/personas/`)
 * @returns {{text:string, file:string}|{error:string}}
 */
function readPersonaFile(config, reference) {
  const rel = String(reference ?? '').trim()
  if (!rel) return { error: 'personaFile 为空' }
  if (path.isAbsolute(rel)) return { error: 'personaFile 必须是相对 config/ 的路径：' + rel }
  const roots = personaRoots(config)
  let escaped = roots.length > 0
  for (const root of roots) {
    const file = path.resolve(root, rel)
    if (file !== root && !file.startsWith(root + path.sep)) continue
    escaped = false
    try {
      const text = stripBom(fs.readFileSync(file, 'utf8')).trim()
      if (text) return { text, file }
    } catch {
      /* try the next root */
    }
  }
  if (escaped) return { error: 'personaFile 越出 config 目录：' + rel }
  return { error: 'personaFile 未找到或为空：' + rel }
}

/**
 * Resolve one role's persona, preferring the referenced Markdown file.
 * A `## 分析维度` section, if present, is parsed and stripped like in diagnosis.
 * @param {any} config runtime config
 * @param {any} entry config role entry
 */
function resolvePersona(config, entry) {
  const inline = String(entry?.persona ?? '')
  const reference = String(entry?.personaFile ?? '').trim()
  if (!reference) {
    const parsed = splitPersonaDimensions(inline)
    return { persona: parsed.text, personaFile: '', personaSource: 'inline', warning: null, dimensions: parsed.dimensions }
  }
  const read = readPersonaFile(config, reference)
  if (read.text) {
    const parsed = splitPersonaDimensions(read.text)
    return { persona: parsed.text, personaFile: reference, personaSource: 'file', warning: null, dimensions: parsed.dimensions }
  }
  return {
    persona: inline,
    personaFile: reference,
    personaSource: inline ? 'fallback' : 'missing',
    warning: (String(entry?.id ?? '') || '角色') + '：' + read.error,
    dimensions: []
  }
}

/** True when a role is the auditor (the closing review role). */
export function isAuditor(role) {
  return String(role?.kind ?? '').toLowerCase() === 'auditor' || String(role?.id ?? '').toLowerCase() === 'auditor'
}

/**
 * Resolve the effective roster.
 * @param {any} config runtime config (config.industry.roles)
 * @param {{only?:string[], exclude?:string[]}} [options]
 */
export function resolveRoles(config, options = {}) {
  const configured = config?.industry?.roles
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
    const persona = resolvePersona(config, { ...entry, id })
    roles.push({
      id,
      name: String(entry.name ?? id),
      kind: String(entry.kind ?? 'analyst'),
      focus: String(entry.focus ?? ''),
      persona: persona.persona,
      personaFile: persona.personaFile,
      personaSource: persona.personaSource,
      warning: persona.warning,
      dimensions: persona.dimensions
    })
  }
  return roles
}

/** Persona-resolution problems of a resolved roster, as user-facing warnings. */
export function personaWarnings(roles) {
  return (roles ?? []).map((role) => role.warning).filter(Boolean)
}

/** Look one role up by id. @param {any} config @param {string} id */
export function findRole(config, id) {
  const wanted = String(id ?? '').toLowerCase()
  return resolveRoles(config).find((role) => role.id === wanted) ?? null
}
