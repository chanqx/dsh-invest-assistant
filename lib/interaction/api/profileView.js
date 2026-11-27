/**
 * L1 interaction facade for the company dossier.
 *
 * The business layer (lib/application/companyProfile.js) returns a structured
 * profile only. Rendering — Markdown for tools/CLI, interactive HTML for the web
 * UI — belongs to the interaction layer, so the view imports live here instead
 * of inside the business service.
 * @module lib/interaction/api/profileView
 */
import { companyProfile } from '../../application/companyProfile.js'
import { writeArtifact } from '../../core/util.js'
import { renderProfile } from '../view/profileMarkdown.js'
import { renderInteractivePage } from '../view/interactiveHtml.js'

/**
 * Build the company dossier and render it.
 * @param {object} config loaded config
 * @param {string} inputTicker bare ticker
 * @param {object} [options] see companyProfile plus `html`
 * @returns {Promise<object>} companyProfile result plus markdown/html/htmlPath
 */
export async function companyProfileView(config, inputTicker, options = {}) {
  const result = await companyProfile(config, inputTicker, options)
  if (!result.ok) return result
  const ticker = result.ticker
  const markdown = renderProfile(result.view)
  let html = null
  let htmlPath = null
  if (options.html) {
    html = renderInteractivePage(result.profile, ticker + ' 公司财务档案')
    htmlPath = writeArtifact(config.paths, 'profile', ticker + '_profile.html', html)
  }
  return { ...result, markdown, html, htmlPath }
}

export { renderProfile }
