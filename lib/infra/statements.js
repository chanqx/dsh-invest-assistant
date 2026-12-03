/**
 * Statements source selection (L4): asks Futu OpenD first and degrades to the
 * East Money datacenter when OpenD is not available.
 *
 * The statement domain only asks for "the statements of TICKER"; this module
 * owns which provider answers and surfaces the chosen provider so the persisted
 * rows keep a truthful `source` marker.
 * @module lib/infra/statements
 */
import { fetchStatements as fetchEastMoney } from './eastmoney/statements.js'
import { fetchStatements as fetchFutu } from './futu/statements.js'

/** Providers by name, in the order they are preferred when unconfigured. */
const PROVIDERS = { futu: fetchFutu, eastmoney: fetchEastMoney }

/** Fallback order when the configured provider cannot answer. */
const FALLBACK_ORDER = ['futu', 'eastmoney']

/**
 * @param {{ticker:string, periods?:number, config:any, force?:boolean}} options
 * @returns {Promise<{data:any, provider:string, path?:string, warnings?:string[]}>}
 */
export async function fetchStatements(options) {
  const settings = options.config?.sources?.statements ?? {}
  const provider = settings.provider ?? 'futu'
  const primary = PROVIDERS[provider]
  if (!primary) throw new Error(`unknown statements provider: ${provider}`)
  const warnings = []
  try {
    return await primary(options)
  } catch (error) {
    // A stopped OpenD client must not fail the whole build: degrade to the free
    // datacenter, and record why Futu was skipped so the numbers stay traceable.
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
