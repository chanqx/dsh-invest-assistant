/**
 * Shareholder-return source selection (L4): asks Futu OpenD's corporate-action
 * announcements first and degrades to the East Money datacenter when OpenD is
 * not available.
 *
 * Both bridges return the same payload shape, so the L3 shareholder-return
 * service converts either one through `rowsFromCorporateActions`.
 * @module lib/infra/shareholderReturns
 */
import { fetchShareholderReturns as fetchEastMoney } from './eastmoney/shareholderReturns.js'
import { fetchCorporateActions as fetchFutu } from './futu/corporateActions.js'

/** Providers by name. */
const PROVIDERS = { futu: fetchFutu, eastmoney: fetchEastMoney }

/** Fallback order when the configured provider cannot answer. */
const FALLBACK_ORDER = ['futu', 'eastmoney']

/**
 * @param {{ticker:string, config:any, quarters?:number, timeoutMs?:number}} options
 * @returns {Promise<{data:any, provider:string, warnings:string[]}>}
 */
export async function fetchShareholderReturns(options) {
  const settings = options.config?.sources?.shareholderReturns ?? {}
  const provider = settings.provider ?? 'futu'
  const primary = PROVIDERS[provider]
  if (!primary) throw new Error(`unknown shareholder-returns provider: ${provider}`)
  const warnings = []
  try {
    const data = await primary(options)
    return { data, provider, warnings }
  } catch (error) {
    // A stopped OpenD client must not fail the build: degrade to the free
    // datacenter, keeping the reason visible in the result.
    const failures = [`${provider}: ${describeFailure(error)}`]
    if (settings.fallback !== false) {
      for (const name of FALLBACK_ORDER) {
        if (name === provider) continue
        try {
          const data = await PROVIDERS[name](options)
          return {
            data,
            provider: name,
            warnings: [...warnings, ...failures.map((f) => `fell back to ${name} after ${f}`)]
          }
        } catch (fallbackError) {
          failures.push(`${name}: ${describeFailure(fallbackError)}`)
        }
      }
    }
    throw new Error(`no shareholder-returns provider succeeded (${failures.join('; ')})`)
  }
}

/** Short, user-facing reason a provider was skipped. */
function describeFailure(error) {
  const message = String(error?.message ?? error)
  return message.length > 300 ? `${message.slice(0, 300)}…` : message
}
