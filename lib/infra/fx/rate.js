/**
 * Live FX rates: 1 fromCurrency = X toCurrency.
 * Sina Finance first, fallback to Frankfurter. No runtime dependencies.
 * @module lib/infra/fx/rate
 */

/** Fetch live FX rate: 1 fromCurrency = X toCurrency. Sina Finance first, fallback to Frankfurter. */
export async function fetchFxRate(fromCurrency, toCurrency) {
  const from = String(fromCurrency || '').toUpperCase(),
    to = String(toCurrency || '').toUpperCase()
  if (from === to) return { rate: 1, source: 'same currency' }
  // 1) Sina Finance: https://hq.sinajs.cn/list=fx_s{from}{to} (GBK encoded)
  try {
    const res = await fetch('https://hq.sinajs.cn/list=fx_s' + from.toLowerCase() + to.toLowerCase(), {
      headers: { Referer: 'https://finance.sina.com.cn/', 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(8000)
    })
    const buf = await res.arrayBuffer()
    const text = new TextDecoder('gbk').decode(buf)
    const m = text.match(/'([^']*)"/)
    if (m) {
      const parts = m[1].split(',')
      for (const idx of [1, 2, 3]) {
        const v = Number(parts[idx])
        if (Number.isFinite(v) && v > 0.0001 && v < 100000)
          return { rate: v, source: 'Sina 新浪财经 (' + from + '/' + to + ', ' + (parts[0] || '') + ')' }
      }
    }
  } catch (e) {
    /* try next */
  }
  // 2) Reverse Sina quote
  try {
    const res = await fetch('https://hq.sinajs.cn/list=fx_s' + to.toLowerCase() + from.toLowerCase(), {
      headers: { Referer: 'https://finance.sina.com.cn/', 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(8000)
    })
    const text = new TextDecoder('gbk').decode(await res.arrayBuffer())
    const m = text.match(/'([^']*)"/)
    if (m) {
      const parts = m[1].split(',')
      const v = Number(parts[1])
      if (Number.isFinite(v) && v > 0.0001) return { rate: 1 / v, source: 'Sina 新浪财经 (inverse)' }
    }
  } catch (e) {
    /* try next */
  }
  // 3) Frankfurter fallback
  try {
    const res = await fetch('https://api.frankfurter.app/latest?from=' + from + '&to=' + to, {
      signal: AbortSignal.timeout(8000)
    })
    const j = await res.json()
    if (j.rates && j.rates[to]) return { rate: j.rates[to], source: 'Frankfurter (' + (j.date || '') + ')' }
  } catch (e) {
    /* fail */
  }
  return null
}
