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

/**
 * ECharts mirrors, tried in order. Domestic CDNs come first because the page is
 * served to users in mainland China, where jsdelivr is frequently slow or
 * unreachable; jsdelivr stays last as the global fallback.
 */
export const ECHARTS_CDNS = [
  'https://cdn.staticfile.net/echarts/5.5.1/echarts.min.js',
  'https://cdn.bootcdn.net/ajax/libs/echarts/5.5.1/echarts.min.js',
  'https://registry.npmmirror.com/echarts/5.5.1/files/dist/echarts.min.js',
  'https://cdn.jsdelivr.net/npm/echarts@5.5.1/dist/echarts.min.js'
]

/**
 * Inline loader that walks `urls` until ECharts is actually available.
 *
 * A mirror may answer 200 with an error page (lib.baomitu.com does exactly that
 * for this path), so the load event is not proof of success: every attempt
 * re-checks the `echarts` global and moves on when it is still missing.
 * The resulting promise is exposed so a chart can be drawn once loading ends.
 * @param {string[]} urls
 */
function echartsLoader(urls) {
  return `<script>(function(){
  var urls=${JSON.stringify(urls)},i=0;
  window.__ECHARTS_STATUS__='loading';
  window.__ECHARTS_READY__=new Promise(function(resolve){
    function next(){
      if(typeof echarts!=='undefined'){window.__ECHARTS_STATUS__='ready';resolve(true);return}
      if(i>=urls.length){window.__ECHARTS_STATUS__='failed';resolve(false);return}
      var s=document.createElement('script');
      s.src=urls[i++];
      s.onload=next;
      s.onerror=next;
      document.head.appendChild(s);
    }
    next();
  });
})();<\/script>`
}

/** Page chrome shared by the served route and the offline single-file export. */
export function buildUiHtml(title = 'invest-assistant · 公司档案') {
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>${title}</title>
${echartsLoader(ECHARTS_CDNS)}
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
