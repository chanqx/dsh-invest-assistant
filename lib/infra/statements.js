/**
 * Statements source selection (L4): answers from whichever provider
 * `sources.statements` names — East Money's datacenter by default, Futu OpenD
 * when the user opts in — and optionally degrades to the other one.
 *
 * The statement domain only asks for "the statements of TICKER"; this module
 * owns which provider answers and surfaces the chosen provider so the persisted
 * rows keep a truthful `source` marker.
 * @module lib/infra/statements
 */
import { fetchStatements as fetchEastMoney } from './eastmoney/statements.js'
import { fetchStatements as fetchFutu } from './futu/statements.js'

/** Providers by name, in the order they are preferred when unconfigured. */
const PROVIDERS = { eastmoney: fetchEastMoney, futu: fetchFutu }

/** Fallback order when the configured provider cannot answer. */
const FALLBACK_ORDER = ['eastmoney', 'futu']

/**
 * @param {{ticker:string, periods?:number, config:any, force?:boolean}} options
 * @returns {Promise<{data:any, provider:string, path?:string, warnings?:string[]}>}
 */
export async function fetchStatements(options) {
  const settings = options.config?.sources?.statements ?? {}
  // East Money needs no client and no SDK, so it is the default that keeps a
  // fresh install working; Futu OpenD is only used when explicitly selected.
  const provider = settings.provider ?? 'eastmoney'
  const primary = PROVIDERS[provider]
  if (!primary) throw new Error(`unknown statements provider: ${provider}`)
  const warnings = []
  try {
    return await primary(options)
  } catch (error) {
    // When the user opts into a fallback, a stopped OpenD client must not fail
    // the whole build: degrade to the free datacenter, and record why Futu was
    // skipped so the numbers stay traceable.
    const failures = [`${provider}: ${describeFailure(error)}`]
    if (settings.fallback !== false) {
      for (const name of FALLBACK_ORDER) {
        if (name === provider) continue
        try {
          const result = await PROVIDERS[name](options)
          return { ...result, warnings: [...warnings, ...failures.map((f) => `fell back to ${name} after ${f}`)] }
        } catch (fallbackError) {
          failures.push(`${name}: ${describeFailure(fallbackError)}`)
        }
      }
    }
    throw new Error(`no statements provider succeeded (${failures.join('; ')})`)
  }
}

/**
 * Short, user-facing reason a provider was skipped. Futu's own message already
 * explains the OpenD state, so it is used verbatim; everything else is trimmed
 * to keep the combined error readable.
 * @param {any} error
 */
function describeFailure(error) {
  const message = String(error?.message ?? error)
  return message.length > 300 ? `${message.slice(0, 300)}…` : message
}
