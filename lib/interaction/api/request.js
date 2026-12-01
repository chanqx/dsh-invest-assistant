/**
 * Parsing helpers for the host HTTP API query string.
 * Every route takes the same shape of window (`ticker` + `quarters`) and the same
 * boolean flags, so the parsing lives here instead of inside each route handler.
 * @module lib/interaction/api/request
 */

/** Quarter window bounds per route family (the page's 季度数 input). */
export const QUARTER_WINDOW = {
  /** Financial statements and segments keep a long history. */
  statements: { fallback: 16, max: 64 },
  /** Shareholder returns and capex read corporate actions, a shorter horizon. */
  returns: { fallback: 8, max: 48 }
}

/** The ticker from the query string, or null when absent/blank. */
export function readTicker(url) {
  const ticker = (url.searchParams.get('ticker') || '').trim()
  return ticker || null
}

/** The quarter window, clamped into the family's bounds. Defaults to 1..64 / 16. */
export function readQuarters(url, family = QUARTER_WINDOW.statements) {
  const requested = Number(url.searchParams.get('quarters')) || family.fallback
  return Math.max(1, Math.min(family.max, requested))
}

/** True when a boolean flag is present as `1` or `true`. */
export function readFlag(url, name) {
  const raw = url.searchParams.get(name)
  return raw === '1' || raw === 'true'
}

/**
 * Build-state envelope shared by every panel build route, so the page can report
 * failures uniformly no matter which panel triggered the build.
 */
export function buildState(result) {
  return {
    success: result?.success !== false,
    message: result?.message ?? '',
    skipped: result?.skipped === true,
    warnings: result?.warnings ?? []
  }
}
