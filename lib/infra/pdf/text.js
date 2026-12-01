/**
 * L4 PDF-text extraction via a discovered Python interpreter (PyMuPDF etc.).
 * Shared by filing QA and keyword-metrics extraction.
 * @module lib/infra/pdf/text
 */
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isFile } from '../base/util.js'
import { PDF_TEXT_MODULES, resolvePythonWithModules, futuChildEnv } from '../futu/env.js'

const execFileAsync = promisify(execFile)
const PY_MODULES = PDF_TEXT_MODULES

// Python one-liner: open the PDF with the first available library and print
// its text to stdout. fitz (PyMuPDF) has the best CJK support.
const PY_EXTRACT = [
  'import importlib, sys',
  'p = sys.argv[1]',
  'text = None',
  'try:',
  '    import fitz',
  '    d = fitz.open(p); text = chr(10).join(page.get_text() for page in d)',
  'except BaseException:',
  '    try:',
  '        from pypdf import PdfReader',
  '    except BaseException:',
  '        try:',
  '            from PyPDF2 import PdfReader',
  '        except BaseException:',
  '            PdfReader = None',
  '    if PdfReader is not None:',
  '        r = PdfReader(p); text = chr(10).join((pg.extract_text() or "") for pg in r.pages)',
  'if text is not None: sys.stdout.write(text)'
].join('\n')

/** Libraries probed, in order, for PDF text extraction. */
export const PDF_MODULES = PY_MODULES

/**
 * Discover an interpreter with a PDF library and extract text from `file`.
 * @param {{config?:any, file:string, timeoutMs?:number}} options
 * @returns {Promise<{text:string, python?:string, module?:string, error?:string}>}
 */
export async function extractPdfText({ config, file, timeoutMs = 60000 } = {}) {
  let resolved = null
  try {
    resolved = await resolvePythonWithModules({ config, modules: PY_MODULES, kind: 'pdf' })
  } catch (err) {
    return { text: '', error: String(err?.message ?? err) }
  }
  if (!resolved)
    return { text: '', error: 'no Python interpreter with a PDF library (fitz/pymupdf/pypdf/PyPDF2) found' }
  if (!isFile(file))
    return { text: '', error: 'PDF file not found: ' + file, python: resolved.python, module: resolved.module }
  try {
    const { stdout } = await execFileAsync(resolved.python, ['-c', PY_EXTRACT, file], {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
      env: futuChildEnv(config)
    })
    return { text: stdout, python: resolved.python, module: resolved.module }
  } catch (err) {
    return {
      text: '',
      error: String(err?.stderr || err?.message || err).slice(0, 800),
      python: resolved.python,
      module: resolved.module
    }
  }
}
