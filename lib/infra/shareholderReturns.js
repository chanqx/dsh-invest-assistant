/**
 * Shareholder-return source selection (L4): answers from whichever provider
 * `sources.shareholderReturns` names — East Money's datacenter by default, Futu
 * OpenD's corporate-action announcements when the user opts in — and optionally
 * degrades to the other one.
 *
 * Both bridges return the same payload shape, so the L3 shareholder-return
 * service converts either one through `rowsFromCorporateActions`.
 * @module lib/infra/shareholderReturns
 */
import { fetchShareholderReturns as fetchEastMoney } from './eastmoney/shareholderReturns.js'
import { fetchCorporateActions as fetchFutu } from './futu/corporateActions.js'

/** Providers by name. */
const PROVIDERS = { eastmoney: fetchEastMoney, futu: fetchFutu }

/** Fallback order when the configured provider cannot answer. */
const FALLBACK_ORDER = ['eastmoney', 'futu']

/**
 * @param {{ticker:string, config:any, quarters?:number, timeoutMs?:number}} options
 * @returns {Promise<{data:any, provider:string, warnings:string[]}>}
 */
export async function fetchShareholderReturns(options) {
  const settings = options.config?.sources?.shareholderReturns ?? {}
  // East Money needs no client and no SDK, so it is the default that keeps a
  // fresh install working; Futu OpenD is only used when explicitly selected.
  const provider = settings.provider ?? 'eastmoney'
  const primary = PROVIDERS[provider]
  if (!primary) throw new Error(`unknown shareholder-returns provider: ${provider}`)
  const warnings = []
  try {
    const data = await primary(options)
    return { data, provider, warnings }
  } catch (error) {
    // When the user opts into a fallback, a stopped OpenD client must not fail
    // the build: degrade to the free datacenter, keeping the reason visible.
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
