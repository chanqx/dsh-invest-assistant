/**
 * L2 stock-diagnosis: role roster.
 *
 * The roster is content, not code: config/diagnosis/diagnosis.json owns the ids, names,
 * focus labels, personas and optional scorecard dimensions, so a user can reword
 * an advisor or add one without touching the plugin. This module only validates
 * and defaults what it reads.
 * @module lib/application/diagnosis/roles
 */
import fs from 'node:fs'
import path from 'node:path'
import { stripBom } from '../../infra/base/util.js'

/** Heading that introduces a persona's scorecard dimensions inside its Markdown. */
const DIMENSION_HEADING = /^##\s+(?:打分维度|dimensions)\s*$/i

/** Fallback roster used only when the config file is missing entirely. */
const FALLBACK = [
  { id: 'fundamental', name: '基本面分析师', kind: 'analyst', focus: '财务数据', persona: '你是一名严谨的基本面分析师。' },
  { id: 'technical', name: '技术分析师', kind: 'analyst', focus: '交易策略与量价', persona: '你是一名只相信价格与成交量的技术分析师。' },
  { id: 'industry', name: '行业专家', kind: 'analyst', focus: '行业格局与 TAM', persona: '你是一名产业研究专家。' }
]

/**
 * Directories a `personaFile` may point into, highest priority first.
 *
 * The reference is resolved against the same override chain the config files
 * follow — `<workspace>/config/` first, the bundled `config/` second — so a user
 * can reword an advisor's persona in their own workspace and still get the
 * shipped one when they have not.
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
 * Read a role persona from a Markdown file.
 *
 * The reference is always relative to a config root and may not escape it: a
 * config value is user input, and `../../../etc/passwd` must not become a prompt.
 * A missing file is reported, never thrown — one bad reference must not take the
 * whole council down, because every other role can still speak.
 * @param {any} config runtime config
 * @param {string} reference `personaFile` value, e.g. `diagnosis/personas/buffett.md`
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
    // A root that the path escapes proves nothing about the next root, so keep
    // looking before calling the reference invalid.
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
 * Parse one `id | 名称 | hint` row of a persona's dimension list.
 *
 * Both a bullet (`- business | 生意模式 | 需求刚性…`) and a table row
 * (`| business | 生意模式 | 需求刚性… |`) are accepted, so the Markdown stays
 * readable either way. The hint is optional: `- price | 价格` scores a dimension
 * whose judgement is spelled out in the prose above.
 * @param {string} line raw Markdown line
 * @returns {{id:string, name:string, hint:string}|null}
 */
function parseDimensionRow(line) {
  const trimmed = String(line ?? '').trim()
  if (!trimmed) return null
  let body = trimmed
  if (body.startsWith('-') || body.startsWith('*')) body = body.slice(1).trim()
  else if (!body.startsWith('|')) return null
  if (body.startsWith('|')) body = body.replace(/^\|/, '').replace(/\|$/, '')
  const cells = body.split('|').map((cell) => cell.replace(/`/g, '').trim())
  if (cells.length < 2) return null
  const id = cells[0].toLowerCase()
  // A table's `| --- | --- |` separator row and any prose line fall through here.
  if (!/^[a-z][a-z0-9_-]*$/.test(id)) return null
  return { id, name: cells[1] || id, hint: cells.slice(2).join('|').trim() }
}

/**
 * Split a persona's scorecard dimensions out of its Markdown body.
 *
 * The dimensions used to live in config/diagnosis/diagnosis.json, which meant the prose and
 * the dimension list could drift apart without anything noticing. Keeping them in
 * the same file makes the personality and the scorecard one artefact: the section
 * is parsed and then stripped, so the model is not shown the raw definitions twice.
 * A persona without the section keeps its former plain-verdict shape.
 * @param {string} text Markdown persona, already trimmed
 * @returns {{text:string, dimensions:Array<{id:string, name:string, hint:string}>}}
 */
export function splitPersonaDimensions(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const start = lines.findIndex((line) => DIMENSION_HEADING.test(line.trim()))
  if (start < 0) return { text: String(text ?? ''), dimensions: [] }
  // The section runs until the next same-or-higher heading.
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^#{1,2}\s+/.test(lines[index].trim())) {
      end = index
      break
    }
  }
  const dimensions = []
  const seen = new Set()
  for (const line of lines.slice(start + 1, end)) {
    const dimension = parseDimensionRow(line)
    if (!dimension || seen.has(dimension.id)) continue
    seen.add(dimension.id)
    dimensions.push(dimension)
  }
  // A section that yielded no parsable row is left in place: it is probably prose
  // about dimensions rather than a declaration, and dropping it would lose text.
  if (dimensions.length === 0) return { text: String(text ?? ''), dimensions: [] }
  const kept = [...lines.slice(0, start), ...lines.slice(end)]
  return { text: kept.join('\n').trim(), dimensions }
}

/**
 * Resolve one role's persona, preferring the referenced Markdown file.
 *
 * `personaFile` wins when it resolves; the inline `persona` is the fallback, so
 * a role that has both keeps working if the file is deleted, and the caller
 * still learns the file was unusable. Dimensions declared inside the file win
 * over the JSON `dimensions` field, which stays as the fallback for personas
 * whose scorecard has not been moved into Markdown yet.
 * @param {any} config runtime config
 * @param {any} entry config role entry
 * @returns {{persona:string, personaFile:string, personaSource:string, warning:string|null,
 *   dimensions:Array<{id:string, name:string, hint:string}>|null}}
 */
function resolvePersona(config, entry) {
  const inline = String(entry?.persona ?? '')
  const reference = String(entry?.personaFile ?? '').trim()
  if (!reference) return { persona: inline, personaFile: '', personaSource: 'inline', warning: null, dimensions: null }
  const read = readPersonaFile(config, reference)
  if (read.text) {
    const parsed = splitPersonaDimensions(read.text)
    return {
      persona: parsed.text,
      personaFile: reference,
      personaSource: 'file',
      warning: null,
      dimensions: parsed.dimensions
    }
  }
  return {
    persona: inline,
    personaFile: reference,
    personaSource: inline ? 'fallback' : 'missing',
    warning: (String(entry?.id ?? '') || '角色') + '：' + read.error,
    dimensions: null
  }
}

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
 *
 * A persona may be inline (`persona`) or referenced from a Markdown file
 * (`personaFile`), because a real advisor persona runs to hundreds of characters
 * and a JSON string literal is not a readable place to keep that much prose.
 * @param {any} config runtime config (config.diagnosis.roles)
 * @param {{only?:string[], exclude?:string[]}} [options]
 * @returns {Array<{id:string, name:string, kind:string, focus:string, persona:string,
 *   personaFile:string, personaSource:string, warning:string|null,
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
    const persona = resolvePersona(config, { ...entry, id })
    // A persona file that declares its own dimensions owns the scorecard; the
    // config field remains the fallback for inline personas and migrated-away files.
    const fromFile = Array.isArray(persona.dimensions) && persona.dimensions.length > 0
    roles.push({
      id,
      name: String(entry.name ?? id),
      kind: String(entry.kind ?? 'analyst'),
      focus: String(entry.focus ?? ''),
      persona: persona.persona,
      personaFile: persona.personaFile,
      personaSource: persona.personaSource,
      warning: persona.warning,
      dimensions: fromFile ? persona.dimensions : resolveDimensions(entry.dimensions),
      dataReport: Boolean(entry.dataReport)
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
