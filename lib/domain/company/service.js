/**
 * L3 company-list domain: normalize company identity and quote/fundamental
 * fields, documenting each fallback and derived basis.
 * @module lib/domain/company/service
 */

/** Converts nullable external numbers without inventing values. */
function numberOrNull(value) {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function positiveOrNull(value) {
  const number = numberOrNull(value)
  return number !== null && number > 0 ? number : null
}

function round2(value) {
  return Number.isFinite(value) ? Number(value.toFixed(2)) : null
}

/**
 * Build one company-list entry. fin_company supplies identity; the external
 * snapshot fills live fields only when present. Values stay in their original
 * currency and unit; the view owns display formatting. The price currency is
 * the listing currency from the snapshot (e.g. USD for BABA, HKD for 00700),
 * not the reporting currency carried in fin_company; company.currency is only
 * a fallback when the snapshot carries none.
 * @param {{company:object, snapshot:object|null, roe?:{roe:number|null,roeBasis:string|null}|null, warnings?:string[]}} input
 */
export function buildCompanyRecord({ company = {}, snapshot = null, roe = null, warnings = [] } = {}) {
  const ticker = String(company.ticker ?? '').trim()
  const quote = snapshot && typeof snapshot === 'object' ? snapshot : {}
  const price = positiveOrNull(quote.lastPrice)
  const issuedShares = positiveOrNull(quote.issuedShares)
  const outstandingShares = positiveOrNull(quote.outstandingShares)
  const shares = issuedShares ?? outstandingShares
  const sharesBasis = issuedShares !== null ? '已发行股本' : outstandingShares !== null ? '流通股本' : null
  const reportedMarketCap = positiveOrNull(quote.totalMarketVal)
  const derivedMarketCap = price !== null && shares !== null ? price * shares : null
  const marketCap = reportedMarketCap ?? derivedMarketCap
  const marketCapBasis = reportedMarketCap !== null ? '快照总市值' : derivedMarketCap !== null ? '推导：股价×股本' : null
  const peTtm = numberOrNull(quote.peTtm)
  const peStatic = numberOrNull(quote.pe)
  const pe = peTtm ?? peStatic
  const peBasis = peTtm !== null ? 'PE(TTM)' : peStatic !== null ? 'PE(静态)' : null
  let roeValue = numberOrNull(roe?.roe)
  let roeBasis = roeValue !== null ? (roe?.roeBasis ?? 'ROE（诊断口径）') : null
  if (roeValue === null) {
    const netProfit = numberOrNull(quote.netProfit)
    const netAsset = positiveOrNull(quote.netAsset)
    if (netProfit !== null && netAsset !== null) {
      roeValue = round2((netProfit / netAsset) * 100)
      roeBasis = '快照净利润 / 净资产'
    }
  }
  return {
    ticker,
    market: company.market ?? quote.market ?? null,
    name: company.name || quote.name || ticker,
    favorite: Boolean(company.favorite),
    currency: quote.currency ?? company.currency ?? null,
    price,
    shares,
    sharesBasis,
    marketCap,
    marketCapBasis,
    pe,
    peBasis,
    roe: roeValue,
    roeBasis,
    quoteAt: quote.updateTime ?? null,
    quoteSource: snapshot ? 'futu' : null,
    warnings: [...new Set((warnings ?? []).filter(Boolean))]
  }
}
