/**
 * Share-count domain service (L3): issued shares, stock-split history and the
 * number of shares in force on any historical date.
 *
 * Other domains never read a raw share count out of a provider payload and
 * multiply a per-share amount themselves: they ask this module for the shares
 * in force on the action date, which accounts for every split / reverse split
 * that happened after that date (a pre-split per-share dividend times today's
 * post-split share count would otherwise be overstated by the split ratio).
 * @module lib/domain/shareCount
 */

/** Parse a calendar date out of an ISO / "YYYY-MM-DD" / "YYYY/MM/DD" string. */
function isoDate(value) {
  const match = String(value ?? '').match(/(\d{4})\D(\d{1,2})\D(\d{1,2})/)
  if (!match) return null
  return `${match[1]}-${String(match[2]).padStart(2, '0')}-${String(match[3]).padStart(2, '0')}`
}

/**
 * Turn one split `rate` ('1→10', '2→3', '10→1') into the multiplier applied to
 * the share count (10, 1.5 and 0.1 respectively). Returns null when the text
 * is not a recognizable split ratio.
 * @param {string} rate
 * @returns {number|null}
 */
export function splitFactor(rate) {
  const match = String(rate ?? '').trim().match(/^([0-9]+(?:\.[0-9]+)?)\s*(?:→|->|:)\s*([0-9]+(?:\.[0-9]+)?)$/)
  if (!match) return null
  const from = Number(match[1])
  const to = Number(match[2])
  if (!(from > 0) || !(to > 0)) return null
  return to / from
}

/**
 * Normalize raw provider split records into `[{date, factor}]` sorted oldest
 * first. Records without a usable date or ratio are ignored.
 * @param {any[]} rawSplits
 * @returns {Array<{date:string, factor:number}>}
 */
export function normalizeSplits(rawSplits) {
  const out = []
  for (const item of Array.isArray(rawSplits) ? rawSplits : []) {
    const factor = splitFactor(item?.rate)
    if (!(Number.isFinite(factor) && factor > 0)) continue
    const date = isoDate(item?.dir_deci_pub_date_str ?? item?.dir_deci_pub_date)
    if (!date) continue
    out.push({ date, factor })
  }
  return out.sort((a, b) => a.date.localeCompare(b.date))
}

/**
 * Cumulative split multiplier applied AFTER `date` up to today. A split whose
 * effective date is strictly later than the action date is still ahead of it,
 * so it enlarges the current share count relative to the shares in force then.
 * @param {any[]} rawSplits
 * @param {string|null} date
 * @returns {number}
 */
export function cumulativeSplitFactor(rawSplits, date) {
  const day = isoDate(date)
  if (!day) return 1
  let factor = 1
  for (const split of normalizeSplits(rawSplits)) {
    if (split.date > day) factor *= split.factor
  }
  return factor
}

/**
 * Shares in force on `date`, given the CURRENT issued share count. The current
 * count is divided by the cumulative split factor of every split that happened
 * after that date (reverse splits divide by a factor below 1).
 * @param {number|null} currentShares
 * @param {any[]|null|undefined} rawSplits
 * @param {string|null} date
 * @returns {number|null}
 */
export function sharesAtDate(currentShares, rawSplits, date) {
  const shares = Number(currentShares)
  if (!(Number.isFinite(shares) && shares > 0)) return null
  const factor = cumulativeSplitFactor(rawSplits, date)
  if (!(Number.isFinite(factor) && factor > 0)) return shares
  return shares / factor
}
