/**
 * Interactive company-profile page (design: view layer).
 * Composes the page from three sibling modules — stylesheet, static markup and
 * client script — into one self-contained HTML document. No data access here.
 * @module lib/interaction/view/interactiveHtml
 */
import { PAGE_STYLES } from './ui/interactiveStyles.js'
import { COMPANY_STYLES } from './ui/interactiveCompanyStyles.js'
import { PAGE_MARKUP } from './ui/interactiveMarkup.js'
import { PAGE_SCRIPT } from './ui/interactiveClient.js'

/** Page chrome shared by the served route and the offline single-file export. */
export function buildUiHtml(title = 'invest-assistant · 公司档案') {
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>${title}</title>
<script src="https://cdn.jsdelivr.net/npm/echarts@5.5.1/dist/echarts.min.js"><\/script>
<style>${PAGE_STYLES}${COMPANY_STYLES}</style></head><body>${PAGE_MARKUP}<script>${PAGE_SCRIPT}</script></body></html>`
}

/** The single-page interactive dossier (five sections, trend/composition). */
export const UI_HTML = buildUiHtml()

/**
 * Return the interactive page markup, optionally with an embedded profile so the
 * generated file works offline (file://) without the Host API.
 * @param {object} [profile] structured profile from profileData.buildRichProfile
 * @param {string} [title] page title override
 */
export function renderInteractivePage(profile, title) {
  let html = title ? buildUiHtml(String(title).replace(/[<>&]/g, '')) : UI_HTML
  if (profile && profile.identity) {
    const payload =
      '<script>window.__INVEST_PROFILE__=' + JSON.stringify(profile).replace(/</g, '\\u003c') + ';<\/script>'
    html = html.replace('</head>', payload + '</head>')
  }
  return html
}
