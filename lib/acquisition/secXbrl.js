/**
 * SEC EDGAR XBRL adapter: turns a US issuer's companyfacts document into the
 * futu-shaped statements JSON consumed by mapStatements().
 *
 * Why this exists: an issuer may be covered by no recorded fixture, no futu
 * gateway and no HTTP endpoint (e.g. LI), yet still file machine-readable XBRL
 * with the SEC. This adapter fills that gap using only public filings.
 * @module lib/acquisition/secXbrl
 */
import { fetchText } from '../core/util.js'

/** GET a JSON document with a timeout. @param {string} url @param {{headers?:object,timeoutMs?:number}} [options] */
async function fetchJson(url, options = {}) {
  const { text } = await fetchText(url, { timeoutMs: options.timeoutMs ?? 30000, headers: options.headers })
  return JSON.parse(text)
}

const SEC_UA = 'dsh-invest-assistant (local research; contact: set download.userAgent)'
const SEC_TICKERS_URL = 'https://www.sec.gov/files/company_tickers.json'
const SEC_FACTS_URL = (cik) => `https://data.sec.gov/api/xbrl/companyfacts/CIK${String(cik).padStart(10, '0')}.json`

// US-GAAP tag fallbacks per futu fieldId. Ordered: first tag that has data wins.
const TAG_MAP = {
  income: {
    8002: ['RevenueFromContractWithCustomerExcludingAssessedTax', 'Revenues', 'RevenueFromContractWithCustomerIncludingAssessedTax', 'SalesRevenueNet'],
    8003: ['CostOfRevenue', 'CostOfGoodsAndServicesSold'],
    8004: ['GrossProfit'],
    8005: ['OperatingExpenses'],
    8007: ['SellingGeneralAndAdministrativeExpense'],
    8008: ['SellingAndMarketingExpense'],
    8010: ['ResearchAndDevelopmentExpense'],
    8011: ['DepreciationDepletionAndAmortization', 'DepreciationAmortizationAndAccretionNet'],
    8013: ['InterestExpense'],
    8017: ['OperatingIncomeLoss'],
    8034: ['IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest', 'IncomeLossFromContinuingOperationsBeforeIncomeTaxesMinorityInterestAndIncomeLossFromEquityMethodInvestments'],
    8035: ['IncomeTaxExpenseBenefit'],
    // NetIncomeLoss is rarely tagged by foreign private issuers; ProfitLoss (net
    // income including NCI) and the common-stockholder variants are far more common.
    8037: ['NetIncomeLoss', 'ProfitLoss'],
    8043: ['NetIncomeLossAvailableToCommonStockholdersBasic', 'NetIncomeLossAttributableToParent', 'ProfitLoss'],
  },
  balance: {
    8001: ['Assets'],
    8002: ['AssetsCurrent'],
    8003: ['CashAndCashEquivalentsAtCarryingValue'],
    8004: ['ShortTermInvestments', 'MarketableSecuritiesCurrent'],
    8005: ['AccountsReceivableNetCurrent', 'AccountsReceivableNetCurrent'],
    8008: ['InventoryNet'],
    8022: ['AssetsNoncurrent'],
    8024: ['PropertyPlantAndEquipmentNet'],
    8030: ['IntangibleAssetsNetExcludingGoodwill'],
    8031: ['Goodwill'],
    8055: ['Liabilities'],
    8056: ['LiabilitiesCurrent'],
    8057: ['ShortTermBorrowings', 'ShortTermBorrowingsAndCurrentPortionOfLongTermDebt'],
    8058: ['AccountsPayableCurrent'],
    8083: ['LiabilitiesNoncurrent'],
    8084: ['LongTermDebtNoncurrent', 'LongTermDebt'],
    8100: ['StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest', 'StockholdersEquity'],
    8101: ['StockholdersEquity'],
    8103: ['AdditionalPaidInCapital'],
    8104: ['RetainedEarningsAccumulatedDeficit'],
  },
  cashflow: {
    8015: ['NetCashProvidedByUsedInOperatingActivities'],
    8016: ['DepreciationDepletionAndAmortization'],
    8042: ['NetCashProvidedByUsedInInvestingActivities'],
    8046: ['PaymentsToAcquirePropertyPlantAndEquipment', 'PaymentsToAcquireProductiveAssets', 'PaymentsToAcquirePropertyPlantAndEquipmentIntangibleAssetsOtherThanGoodwill'],
    8056: ['NetCashProvidedByUsedInFinancingActivities'],
    8067: ['CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents'],
    8068: ['CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalentsPeriodIncreaseDecreaseIncludingExchangeRateEffect'],
  },
}

/** Resolve a US ticker to its SEC CIK. @param {string} ticker */
export async function resolveCik(ticker) {
  const doc = await fetchJson(SEC_TICKERS_URL, { headers: { 'User-Agent': SEC_UA } })
  const hit = Object.values(doc ?? {}).find((x) => String(x?.ticker).toUpperCase() === String(ticker).toUpperCase())
  return hit ? Number(hit.cik_str) : null
}

function parseDate(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text ?? ''))
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null
}

function daysBetween(start, end) {
  const a = parseDate(start), b = parseDate(end)
  if (!a || !b) return null
  return Math.round((b - a) / 86400000)
}

/**
 * Build a futu-shaped statements document from SEC companyfacts.
 * Flow facts are emitted as annual (FY) reports when their span covers a year,
 * and as single-quarter rows when their span is ~3 months. Instant facts
 * (balance sheet) become point-in-time reports.
 * @param {{ticker:string, cik:number, facts:any, currency?:string}} options
 */
export function statementsFromFacts({ ticker, cik, facts, currency: forcedCurrency }) {
  const usGaap = facts?.facts?.['us-gaap'] ?? {}
  const out = { ticker, code: ticker, market: 'US', currency: null, unit: 'million', financialType: 10, cumulative: false, statements: {}, errors: [] }
  const byPeriod = new Map()
  const note = (statement, periodEnd, ftype, fieldId, value) => {
    const key = statement + '|' + periodEnd + '|' + ftype
    if (!byPeriod.has(key)) byPeriod.set(key, { statement, periodEnd, ftype, currency: null, items: new Map() })
    const rep = byPeriod.get(key)
    if (rep.items.has(fieldId)) return
    rep.items.set(fieldId, value)
  };
  for (const statement of ['income', 'balance', 'cashflow']) {
    const map = TAG_MAP[statement] ?? {}
    const isBalance = statement === 'balance'
    for (const [fieldId, tags] of Object.entries(map)) {
      // Merge ACROSS tags, not just the first one that has any data: a lower
      // priority tag often covers periods the preferred tag does not (foreign
      // private issuers tag ProfitLoss where NetIncomeLoss is stale). Earlier
      // tags win for the same period because note() keeps the first write.
      for (const tag of tags) {
        const def = usGaap[tag]
        if (!def) continue
        const units = def.units ?? {}
        const unitKey = Object.keys(units).find((u) => /^[A-Z]{3}$/.test(u)) ?? Object.keys(units)[0]
        const rows = units[unitKey] ?? []
        if (!rows.length) continue
        if (!out.currency && /^[A-Z]{3}$/.test(unitKey)) out.currency = unitKey
        for (const row of rows) {
          const end = row.end
          if (!end) continue
          const value = Number(row.val)
          if (!Number.isFinite(value)) continue
          if (isBalance) {
            if (row.start) continue // instant facts only
            note(statement, end, 1, Number(fieldId), value / 1e6)
            continue
          }
          const span = daysBetween(row.start, end)
          if (!span) continue
          if (span >= 330) note(statement, end, 7, Number(fieldId), value / 1e6) // FY
          else if (span >= 80 && span <= 100) note(statement, end, 9, Number(fieldId), value / 1e6) // single quarter
        }
      }
    }
  }
  const statements = { income: [], balance: [], cashflow: [] }
  for (const rep of byPeriod.values()) {
    const items = [...rep.items.entries()].map(([fieldId, value]) => ({ fieldId, value, yoy: null, qoq: null }))
    if (!items.length) continue
    statements[rep.statement].push({ period: rep.periodEnd, periodEnd: rep.periodEnd, fiscalYear: null, ftype: rep.ftype, currency: out.currency, items })
  }
  for (const key of Object.keys(statements)) {
    statements[key].sort((a, b) => String(a.periodEnd).localeCompare(String(b.periodEnd)))
    out.statements[key] = { fields: [], reports: statements[key] }
  }
  if (forcedCurrency) out.currency = forcedCurrency
  return out
}

/** Fetch + normalise SEC statements for a ticker. @param {{ticker:string, currency?:string}} options */
export async function fetchSecStatements({ ticker, currency }) {
  const cik = await resolveCik(ticker)
  if (!cik) throw new Error(`SEC EDGAR has no CIK for ${ticker}`)
  const facts = await fetchJson(SEC_FACTS_URL(cik), { headers: { 'User-Agent': SEC_UA } })
  const data = statementsFromFacts({ ticker, cik, facts, currency })
  const total = Object.values(data.statements).reduce((n, b) => n + (b.reports?.length ?? 0), 0)
  if (!total) throw new Error(`SEC XBRL has no usable statements for ${ticker} (CIK ${cik})`)
  return { data, cik }
}
