/**
 * L2 shared: web source whitelist for the analysis councils.
 *
 * The council cannot perform searches itself — retrieval happens through the
 * host's `web_fetch` / `web_search` tools. The whitelist therefore works on two
 * levels: it is rendered into the prompt so members aim at approved domains, and
 * every cited source URL is checked afterwards so an out-of-list citation is
 * *visible* in the report rather than silently trusted.
 *
 * Domains are grouped by network region because mainland-China users can reach
 * domestic sites reliably while global ones may need a proxy; grouping lets the
 * prompt tell members which sources are likely usable.
 * @module lib/application/whitelist
 */

/** Region keys, most-reachable first for a mainland-China user. */
export const REGIONS = ['domestic', 'global']

/** Chinese label of each region, for prompts and reports. */
export const REGION_LABEL = { domestic: '境内', global: '境外' }

/** Verification states a cited source can carry. */
export const SOURCE_STATE = { ALLOWED: 'allowed', BLOCKED: 'blocked', UNLISTED: 'unlisted' }

/**
 * Normalize a configured domain: lowercase, strip scheme / path / wildcard / port.
 * `https://www.Example.com/path` and `*.example.com` both become `example.com`.
 * @param {string} value
 * @returns {string}
 */
export function normalizeDomain(value) {
  let host = String(value ?? '').trim().toLowerCase()
  if (!host) return ''
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
  host = host.split('/')[0]
  host = host.split('@').pop()
  host = host.replace(/:\d+$/, '')
  host = host.replace(/^\*\./, '').replace(/^\./, '')
  return host
}

/**
 * Read the configured whitelist into `{domestic:string[], global:string[]}`.
 *
 * Accepts either `{domestic, global}` or a flat array (treated as global). A
 * missing or empty configuration yields empty lists, which disables checking —
 * an unconfigured whitelist must never block a run.
 * @param {any} config runtime config
 * @returns {{domestic:string[], global:string[]}}
 */
export function webWhitelist(config) {
  const raw = config?.network?.webWhitelist ?? config?.industry?.webWhitelist ?? null
  /** @type {{domestic:string[], global:string[]}} */
  const out = { domestic: [], global: [] }
  const push = (region, values) => {
    if (!Array.isArray(values)) return
    for (const value of values) {
      const domain = normalizeDomain(value)
      if (!domain) continue
      if (!out[region].includes(domain)) out[region].push(domain)
    }
  }
  if (Array.isArray(raw)) {
    push('global', raw)
    return out
  }
  if (raw && typeof raw === 'object') {
    push('domestic', raw.domestic ?? raw.cn)
    push('global', raw.global ?? raw.overseas ?? raw.intl)
  }
  return out
}

/** True when no whitelist is configured at all. */
export function whitelistEmpty(list) {
  return !list || ((list.domestic?.length ?? 0) === 0 && (list.global?.length ?? 0) === 0)
}

/**
 * Whether a host matches a domain entry. A subdomain of an approved domain is
 * allowed (`data.sec.gov` under `sec.gov`), but a lookalike is not
 * (`sec.gov.evil.com` must not match `sec.gov`).
 * @param {string} host
 * @param {string} domain
 */
export function hostMatches(host, domain) {
  const target = normalizeDomain(host)
  const base = normalizeDomain(domain)
  if (!target || !base) return false
  return target === base || target.endsWith('.' + base)
}

/** Extract the host of a URL, or '' when it is not an absolute http(s) URL. */
export function hostOf(url) {
  const text = String(url ?? '').trim()
  if (!text) return ''
  try {
    const parsed = new URL(text)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    return parsed.hostname.toLowerCase()
  } catch {
    return ''
  }
}

/**
 * Classify one cited source against the whitelist.
 *
 * A source with no URL cannot be verified, so it is `unlisted` rather than
 * allowed: the report already requires a link for outside data, and treating a
 * missing link as fine would make the whole check pointless.
 * @param {{name?:string, url?:string}} source
 * @param {{domestic:string[], global:string[]}} list
 * @returns {{state:string, host:string, region:string}}
 */
export function classifySource(source, list) {
  const host = hostOf(source?.url)
  if (!host) return { state: SOURCE_STATE.UNLISTED, host: '', region: '' }
  for (const region of REGIONS) {
    for (const domain of list?.[region] ?? []) {
      if (hostMatches(host, domain)) return { state: SOURCE_STATE.ALLOWED, host, region }
    }
  }
  return { state: SOURCE_STATE.BLOCKED, host, region: '' }
}

/**
 * Annotate every module's `sources` with its whitelist verdict.
 *
 * Returns new verdict objects; the input is left untouched so callers can keep
 * the raw model output. `checked` is false when no whitelist is configured, in
 * which case sources pass through unchanged.
 * @param {Array<any>} verdicts
 * @param {any} config
 * @returns {{verdicts:Array<any>, checked:boolean, violations:Array<any>}}
 */
export function annotateSources(verdicts, config) {
  const list = webWhitelist(config)
  if (whitelistEmpty(list)) return { verdicts: verdicts ?? [], checked: false, violations: [] }
  /** @type {Array<any>} */
  const violations = []
  const annotated = (verdicts ?? []).map((verdict) => {
    const sources = (verdict?.sources ?? []).map((source) => {
      const verdictState = classifySource(source, list)
      if (verdictState.state !== SOURCE_STATE.ALLOWED) {
        violations.push({
          agentId: verdict.agentId,
          name: verdict.name ?? verdict.agentId,
          source: source.name ?? '',
          url: source.url ?? '',
          host: verdictState.host,
          state: verdictState.state
        })
      }
      return { ...source, whitelist: verdictState.state, host: verdictState.host, region: verdictState.region }
    })
    return { ...verdict, sources }
  })
  return { verdicts: annotated, checked: true, violations }
}

/**
 * Render the whitelist for the system prompt. Domestic domains are listed first
 * with an explicit note that global ones may need a proxy, so a member can prefer
 * reachable sources instead of burning steps on blocked ones.
 * @param {{domestic:string[], global:string[]}} list
 */
export function whitelistPromptText(list) {
  if (whitelistEmpty(list)) return ''
  const lines = [
    '联网来源白名单（只允许引用下列域名，其它域名一律不得作为来源）：'
  ]
  for (const region of REGIONS) {
    const domains = list?.[region] ?? []
    if (!domains.length) continue
    const suffix = region === 'global' ? '（境外站点，当前网络可能需要代理；不可达时改用境内来源或写「数据不足」）' : ''
    lines.push(REGION_LABEL[region] + '：' + domains.join('、') + suffix)
  }
  lines.push(
    '白名单之外的来源即使检索到也不得引用；确实只有白名单外信息可用时，把该点写进 gaps 并说明原因。',
    '没有可核验链接的来源视为无效来源。'
  )
  return lines.join('\n')
}

/**
 * Pull every http(s) URL out of one block of model-written text.
 *
 * Diagnosis verdicts carry no `sources` array — links live inside `thesis`,
 * `keyPoints`, `risks` — so the URL has to be recovered from prose. Trailing
 * punctuation that the sentence owns (not the URL) is trimmed.
 * @param {string} text
 * @returns {string[]}
 */
export function urlsInText(text) {
  const found = String(text ?? '').match(/https?:\/\/[^\s)\]>"'，。；、）】》]+/g) ?? []
  const urls = []
  for (const raw of found) {
    const url = raw.replace(/[.,;:!?]+$/, '')
    if (url && !urls.includes(url)) urls.push(url)
  }
  return urls
}

/** Every text field of one diagnosis verdict that may cite a URL. */
function verdictTexts(verdict) {
  const texts = [verdict?.thesis, ...(verdict?.keyPoints ?? []), ...(verdict?.risks ?? [])]
  for (const item of verdict?.challenges ?? []) texts.push(item?.point)
  for (const item of verdict?.dimensions ?? []) texts.push(item?.summary)
  for (const row of verdict?.dataReport?.rows ?? []) {
    for (const cell of row?.values ?? []) texts.push(cell)
  }
  return texts.filter((text) => typeof text === 'string' && text.includes('http'))
}

/**
 * Check the URLs cited in diagnosis verdicts against the whitelist.
 *
 * Returns the verdicts untouched plus the violations list, because diagnosis
 * verdicts are a fixed schema that the model fills — adding a per-source field
 * would break structured output. `checked` is false when no whitelist is set.
 * @param {Array<any>} verdicts
 * @param {any} config
 * @returns {{verdicts:Array<any>, checked:boolean, violations:Array<any>}}
 */
export function annotateDiagnosis(verdicts, config) {
  const list = webWhitelist(config)
  if (whitelistEmpty(list)) return { verdicts: verdicts ?? [], checked: false, violations: [] }
  /** @type {Array<any>} */
  const violations = []
  const seen = new Set()
  for (const verdict of verdicts ?? []) {
    for (const text of verdictTexts(verdict)) {
      for (const url of urlsInText(text)) {
        const state = classifySource({ url }, list)
        if (state.state === SOURCE_STATE.ALLOWED) continue
        const key = String(verdict.agentId) + '|' + url
        if (seen.has(key)) continue
        seen.add(key)
        violations.push({
          agentId: verdict.agentId,
          name: verdict.name ?? verdict.agentId,
          source: state.host || url,
          url,
          host: state.host,
          state: state.state
        })
      }
    }
  }
  return { verdicts: verdicts ?? [], checked: true, violations }
}
