import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import {
  build,
  ensureTranslated,
  forceBuild,
  parseStoredMarkdown,
  query,
  toMarkdown,
  toTranslatedMarkdown
} from '../lib/domain/earningsCall/service.js'
import { splitText } from '../lib/infra/translate/llm.js'
import { fetchTranscript } from '../lib/infra/stockanalysis/transcripts.js'
import { buildEarningsCall, getEarningsCall, resolveTranslator } from '../lib/application/earningsCall.js'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'earnings-call-domain-'))
}

/** Persist a stored transcript document so query can see it. */
function seed(config, ticker, period, body = 'seeded') {
  const dir = path.join(config.paths.earningsCall, ticker)
  fs.mkdirSync(dir, { recursive: true })
  const [year, quarter] = period.split('Q')
  const file = path.join(dir, `${year}-Q${quarter}.md`)
  fs.writeFileSync(file, body)
  return file
}

/** A fake index listing; test doubles keep the suite offline. */
function listingOf(quarters) {
  return async (ticker) => ({
    ticker: String(ticker).toUpperCase(),
    listing: null,
    indexUrl: 'https://example.test/transcripts/',
    quarters: quarters.map((p) => {
      const [year, quarter] = p.split('Q')
      return { year: Number(year), quarter: Number(quarter), url: `https://example.test/${year}-q${quarter}` }
    })
  })
}

/** A fake detail page fetch producing a minimum viable transcript. */
function fetcher(wordCount = 400) {
  const calls = []
  const fetch = async (url) => {
    calls.push(url)
    const sentences = Array.from({ length: 4 }, (_, i) => ({
      startSec: i * 30,
      endSec: i * 30 + 29,
      text: new Array(Math.ceil(wordCount / 4)).fill('word').join(' ')
    }))
    return {
      url,
      title: 'Fake call',
      heading: 'Earnings Call: Q3 2026',
      callDate: 'Dec 2, 2026',
      year: 2026,
      quarter: 3,
      turns: [{ speaker: 'Operator', startSec: 0, endSec: 120, text: sentences.map((s) => s.text).join(' '), sentences }],
      wordCount
    }
  }
  return { fetch, calls }
}

test('earningsCall: query lists stored quarters newest first and never fetches', () => {
  const config = loadConfig({ home: tempHome() })
  seed(config, 'TCOM', '2026Q3')
  seed(config, 'TCOM', '2025Q4')
  seed(config, 'TCOM', '2025Q1')

  const result = query(config, 'TCOM')
  assert.equal(result.ticker, 'TCOM')
  assert.deepEqual(result.periods, ['2026Q3', '2025Q4', '2025Q1'])
  assert.equal(result.fileCount, 3)
  assert.equal(result.dir, path.join(config.paths.earningsCall, 'TCOM'))
})

test('earningsCall: build only fills the missing quarters', async () => {
  const config = loadConfig({ home: tempHome() })
  seed(config, 'TCOM', '2026Q3')
  const { fetch, calls } = fetcher()

  const result = await build(config, 'TCOM', {
    periods: '2026Q3,2026Q2',
    list: listingOf(['2026Q3', '2026Q2']),
    fetch
  })

  assert.equal(result.success, true)
  assert.deepEqual(
    result.built.map((b) => b.period),
    ['2026Q2'],
    '2026Q3 already exists and must not be re-fetched'
  )
  assert.deepEqual(result.skipped, ['2026Q3'])
  assert.equal(calls.length, 1)
  assert.ok(fs.existsSync(path.join(config.paths.earningsCall, 'TCOM', '2026-Q2.md')))
})

test('earningsCall: build skips everything when the window is already stored', async () => {
  const config = loadConfig({ home: tempHome() })
  seed(config, 'TCOM', '2026Q3')
  const { fetch, calls } = fetcher()

  const result = await build(config, 'TCOM', { periods: '2026Q3', list: listingOf(['2026Q3']), fetch })
  assert.equal(result.success, true)
  assert.equal(result.skippedBuild, true)
  assert.equal(result.built.length, 0)
  assert.equal(calls.length, 0)
})

test('earningsCall: forceBuild requires an explicit window', async () => {
  const config = loadConfig({ home: tempHome() })
  await assert.rejects(() => forceBuild(config, 'TCOM', {}), /explicit period range/)
  await assert.rejects(() => forceBuild(config, 'TCOM', { periods: '2026Q3' }), /explicit period range/)
})

test('earningsCall: forceBuild re-fetches inside the window', async () => {
  const config = loadConfig({ home: tempHome() })
  seed(config, 'TCOM', '2026Q3')
  const { fetch, calls } = fetcher()

  const result = await forceBuild(config, 'TCOM', {
    startPeriod: '2026Q3',
    endPeriod: '2026Q3',
    list: listingOf(['2026Q3']),
    fetch
  })
  assert.equal(result.success, true)
  assert.deepEqual(result.built.map((b) => b.period), ['2026Q3'])
  assert.equal(calls.length, 1)
})

test('earningsCall: build reports unavailability without throwing', async () => {
  const config = loadConfig({ home: tempHome() })
  const result = await build(config, '600519', { list: async () => ({ quarters: [], message: '无索引' }) })
  assert.equal(result.success, false)
  assert.match(result.message, /无索引/)
})

test('earningsCall: a thin transcript fails the quarter but keeps the report', async () => {
  const config = loadConfig({ home: tempHome() })
  const { fetch } = fetcher(10)

  const result = await build(config, 'TCOM', { periods: '2026Q3', list: listingOf(['2026Q3']), fetch })
  assert.equal(result.success, false)
  assert.equal(result.built.length, 0)
  assert.equal(result.failures.length, 1)
  assert.match(result.failures[0].reason, /疑似不完整/)
})

test('earningsCall: toMarkdown splits prepared remarks from Q&A and stamps turns', () => {
  const transcript = {
    year: 2026,
    quarter: 3,
    callDate: 'Dec 2, 2026',
    wordCount: 12,
    turns: [
      { speaker: 'Operator', startSec: 0, endSec: 5, text: 'Welcome to the call.' },
      { speaker: 'Jane Sun', startSec: 65, endSec: 70, text: 'Good morning, everyone.' },
      { speaker: 'Jane Sun', startSec: 71, endSec: 75, text: 'Please open the line for questions.' },
      { speaker: 'Operator', startSec: 80, endSec: 85, text: 'Our first question comes from Alice.' }
    ]
  }
  const md = toMarkdown(transcript, { ticker: 'TCOM', url: 'https://example.test/x', source: 'stockanalysis' })
  assert.match(md, /^# TCOM 2026Q3 电话会纪要/)
  const [remarks] = md.split('## 问答')
  assert.match(remarks, /## 业绩陈述/)
  assert.match(remarks, /Please open the line for questions/)
  assert.match(md.split('## 问答')[1], /first question comes from Alice/)
  assert.match(md, /\*\*Jane Sun\*\* `\[01:05\]`/)
})

test('earningsCall: parseStoredMarkdown round-trips a stored document', () => {
  const md = [
    '# TCOM 2026Q3 电话会纪要',
    '',
    '- 数据源：stockanalysis',
    '',
    '## 业绩陈述',
    '',
    '**Wendy Huang** `[00:00]`',
    '',
    'Good evening.',
    '',
    '## 问答',
    '',
    '**Jane Sun** `[01:05]`',
    '',
    'Thanks for the question.',
    ''
  ].join('\n')
  const parsed = parseStoredMarkdown(md)
  assert.deepEqual(parsed.sections.map((s) => s.title), ['业绩陈述', '问答'])
  assert.equal(parsed.sections[0].turns[0].speaker, 'Wendy Huang')
  assert.equal(parsed.sections[0].turns[0].time, '00:00')
  assert.equal(parsed.sections[0].turns[0].text, 'Good evening.')
  assert.equal(parsed.sections[1].turns[0].time, '01:05')
  assert.match(parsed.head.join('\n'), /数据源：stockanalysis/)
})

test('earningsCall: splitText keeps chunks under the limit without losing text', () => {
  const text = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} of the paragraph.`).join(' ')
  const chunks = splitText(text, 120)
  assert.ok(chunks.length > 1)
  for (const chunk of chunks) assert.ok(chunk.length <= 120, `chunk too long: ${chunk.length}`)
  // Same words, same order: chunking may reshape whitespace but never drops content.
  const words = (s) => s.split(/\s+/).filter(Boolean).join(' ')
  assert.equal(words(chunks.join(' ')), words(text))
})

test('earningsCall: ensureTranslated writes a bilingual sibling and reuses it', async () => {
  const config = loadConfig({ home: tempHome() })
  const file = seed(config, 'TCOM', '2026Q3', toMarkdown(
    {
      year: 2026,
      quarter: 3,
      callDate: 'Dec 2, 2026',
      wordCount: 12,
      turns: [
        { speaker: 'Operator', startSec: 0, endSec: 5, text: 'Welcome to the call.' },
        { speaker: 'Jane Sun', startSec: 65, endSec: 70, text: 'Good morning, everyone.' }
      ]
    },
    { ticker: 'TCOM', url: 'https://example.test/x', source: 'stockanalysis' }
  ))
  assert.ok(fs.existsSync(file))

  const seen = []
  const translate = async (text) => {
    seen.push(text)
    return '中文：' + text
  }
  const first = await ensureTranslated(config, 'TCOM', '2026Q3', { translate, concurrency: 2 })
  assert.equal(first.success, true)
  assert.equal(first.cached, false)
  assert.equal(first.turns, 2)
  assert.equal(seen.length, 2, 'both turns are translated in the first pass')

  const outFile = path.join(config.paths.earningsCall, 'TCOM', '2026-Q3.zh.md')
  assert.equal(first.file, outFile)
  const doc = fs.readFileSync(outFile, 'utf8')
  assert.match(doc, /中文：Welcome to the call\./)
  assert.match(doc, /中英对照/)
  assert.match(doc, /\*\*Jane Sun（中译）\*\*/)

  const second = await ensureTranslated(config, 'TCOM', '2026Q3', { translate })
  assert.equal(second.cached, true)
  assert.equal(second.turns, 0)
  assert.equal(seen.length, 2, 'the cached pass must not call the engine again')

  const forced = await ensureTranslated(config, 'TCOM', '2026Q3', { translate, force: true })
  assert.equal(forced.cached, false)
  assert.equal(seen.length, 4)
})

test('earningsCall: a failing chunk keeps English text and reports the failure', async () => {
  const config = loadConfig({ home: tempHome() })
  seed(config, 'TCOM', '2026Q3', toMarkdown(
    {
      year: 2026,
      quarter: 3,
      wordCount: 5,
      turns: [{ speaker: 'Operator', startSec: 0, endSec: 5, text: 'Welcome to the call.' }]
    },
    { ticker: 'TCOM', url: 'https://example.test/x', source: 'stockanalysis' }
  ))

  const result = await ensureTranslated(config, 'TCOM', '2026Q3', {
    translate: async () => {
      throw new Error('engine down')
    }
  })
  assert.equal(result.success, false)
  assert.equal(result.failures.length, 1)
  assert.match(result.failures[0].reason, /engine down/)
  assert.match(fs.readFileSync(result.file, 'utf8'), /Welcome to the call\./, 'English survives a failed translation')
})

test('earningsCall: ensureTranslated refuses to translate a quarter with no source', async () => {
  const config = loadConfig({ home: tempHome() })
  await assert.rejects(
    () => ensureTranslated(config, 'TCOM', '2026Q3', { translate: async (t) => t }),
    /还没有英文纪要/
  )
})

test('earningsCall: resolveTranslator prefers injected, then config.llm, then host', () => {
  const injected = resolveTranslator({}, { translator: async (t) => t })
  assert.equal(injected.engine, 'injected')

  const viaConfig = resolveTranslator({ llm: { baseUrl: 'http://x/v1', model: 'm' } }, {})
  assert.match(viaConfig.engine, /^m@http:\/\/x\/v1$/)

  const host = { llm: { prepareCall: async () => ({}) }, route: { provider: 'p', model: 'm' } }
  assert.equal(resolveTranslator({ llm: null }, { hostLlm: host }).engine, 'host:p/m')
  assert.equal(resolveTranslator({ llm: null }, {}), null, 'no engine configured means no translation, not an exception')
})

test('earningsCall: build translates the newly fetched quarter and reuses the copy', async () => {
  const config = loadConfig({ home: tempHome() })
  const { fetch } = fetcher()
  const seen = []
  const translator = async (text) => {
    seen.push(text)
    return '〔中译〕'
  }

  const first = await buildEarningsCall(config, 'TCOM', {
    periods: '2026Q3',
    list: listingOf(['2026Q3']),
    fetch,
    translator,
    // Translation is off by default; a translation test opts in explicitly.
    translate: true
  })
  assert.equal(first.success, true)
  assert.equal(first.translations.length, 1)
  assert.equal(first.translations[0].cached, false)
  assert.ok(seen.length >= 1)
  assert.match(first.translations[0].file, /2026-Q3\.zh\.md$/)

  const before = seen.length
  const second = await buildEarningsCall(config, 'TCOM', {
    periods: '2026Q3',
    list: listingOf(['2026Q3']),
    fetch,
    translator,
    translate: true
  })
  assert.equal(second.translations[0].cached, true)
  assert.equal(seen.length, before, 'a stored Chinese copy is reused, not re-translated')
})

test('earningsCall: translation is off by default even with a translator available', async () => {
  const config = loadConfig({ home: tempHome() })
  const { fetch } = fetcher()
  let calls = 0
  const translator = async (text) => {
    calls++
    return '〔中译〕'
  }
  const result = await buildEarningsCall(config, 'TCOM', {
    periods: '2026Q3',
    list: listingOf(['2026Q3']),
    fetch,
    translator
  })
  assert.equal(result.success, true, 'the transcript is still fetched')
  assert.equal(result.built.length, 1)
  assert.deepEqual(result.translations, [], 'no Chinese copy is produced')
  assert.equal(calls, 0, 'the translator is never invoked')
  assert.match(result.translationNote, /translate=true/)
})

test('earningsCall: build without an explicit period does not translate the whole backlog', async () => {
  const config = loadConfig({ home: tempHome() })
  seed(config, 'TCOM', '2026Q3')
  let calls = 0
  const translator = async (t) => {
    calls++
    return t
  }
  const result = await buildEarningsCall(config, 'TCOM', { list: listingOf(['2026Q3']), translator })
  assert.equal(result.translations.length, 0, 'nothing new was fetched, so nothing is translated')
  assert.equal(calls, 0)
})

test('earningsCall: translate=false is reported instead of silently skipped', async () => {
  const config = loadConfig({ home: tempHome() })
  seed(config, 'TCOM', '2026Q3')
  const result = await buildEarningsCall(config, 'TCOM', {
    periods: '2026Q3',
    list: listingOf(['2026Q3']),
    translate: false,
    translator: async (t) => t
  })
  assert.deepEqual(result.translations, [])
  assert.match(result.translationNote, /translate=true/)
})

test('earningsCall: getEarningsCall fetches one quarter then serves it from disk', async () => {
  const config = loadConfig({ home: tempHome() })
  const { fetch, calls } = fetcher()
  const seen = []
  const translator = async (text) => {
    seen.push(text)
    return '〔中译〕'
  }

  const first = await getEarningsCall(config, 'TCOM', '2026Q3', {
    list: listingOf(['2026Q3']),
    fetch,
    translator,
    translate: true
  })
  assert.equal(first.success, true)
  assert.equal(first.fetched, true)
  assert.equal(first.period, '2026Q3')
  assert.equal(first.translated, true)
  assert.equal(first.translation.cached, false)
  assert.equal(calls.length, 1)

  const second = await getEarningsCall(config, 'TCOM', '2026Q3', {
    list: listingOf(['2026Q3']),
    fetch,
    translator,
    translate: true
  })
  assert.equal(second.fetched, false, 'the stored quarter is not re-fetched')
  assert.equal(calls.length, 1)
  assert.equal(second.translation.cached, true)
  assert.equal(seen.length, 1, 'the stored Chinese copy is reused')
})

/** Stub global fetch for the duration of one test. */
async function withHtmlResponse(html, fn) {
  const original = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: new Map(),
    text: async () => html
  })
  try {
    return await fn()
  } finally {
    globalThis.fetch = original
  }
}

test('earningsCall: fetchTranscript reads untimed sentence markup (current stockanalysis)', async () => {
  const html = [
    '<h1 class="mb-0 text-2xl font-bold">Earnings Call: Q1 2027</h1>',
    '<p class="text-sm font-semibold text-faded">Dec 17, 2026</p>',
    '<div id="transcript-panel-full">',
    '<div class="text-lg font-bold text-default md:text-xl">Operator</div>',
    '<p><span class="transcript-sentence">Hello, everyone.</span> <span class="transcript-sentence">Welcome to the call.</span></p>',
    '<div class="text-lg font-bold text-default md:text-xl">Jane Sun</div>',
    '<p><span class="transcript-sentence">Thank you. Today&rsquo;s topic is AI.</span></p>',
    '</div>'
  ].join('\n')
  const transcript = await withHtmlResponse(html, () => fetchTranscript({}, 'https://example.test/x'))
  assert.equal(transcript.heading, 'Earnings Call: Q1 2027')
  assert.equal(transcript.callDate, 'Dec 17, 2026')
  assert.equal(transcript.year, 2027)
  assert.equal(transcript.quarter, 1)
  assert.deepEqual(transcript.turns.map((t) => t.speaker), ['Operator', 'Jane Sun'])
  assert.equal(transcript.turns[0].text, 'Hello, everyone. Welcome to the call.')
  assert.equal(transcript.turns[1].text, 'Thank you. Today’s topic is AI.')
  assert.equal(transcript.turns[0].startSec, null, 'no timestamps are invented')
  assert.equal(transcript.turns[0].endSec, null)
  assert.equal(transcript.wordCount, 12)
})

test('earningsCall: fetchTranscript still reads the legacy timestamped markup', async () => {
  const html = [
    '<h1 class="mb-0 text-2xl font-bold">Earnings Call: Q3 2026</h1>',
    '<p class="text-sm font-semibold text-faded">Dec 2, 2026</p>',
    '<div id="transcript-panel-full">',
    '<div class="text-lg font-bold text-default md:text-xl">Operator</div>',
    '<p><span class="transcript-sentence" data-start-sec="0" data-end-sec="4">Welcome.</span></p>',
    '<div class="text-lg font-bold text-default md:text-xl">Jane Sun</div>',
    '<p><span class="transcript-sentence" data-start-sec="65.5" data-end-sec="70">Good morning.</span></p>',
    '</div>'
  ].join('\n')
  const transcript = await withHtmlResponse(html, () => fetchTranscript({}, 'https://example.test/x'))
  assert.equal(transcript.turns.length, 2)
  assert.equal(transcript.turns[0].startSec, 0)
  assert.equal(transcript.turns[0].endSec, 4)
  assert.equal(transcript.turns[1].startSec, 65.5)
  assert.equal(transcript.turns[1].endSec, 70)
})

test('earningsCall: untimed turns round-trip through markdown and translation', () => {
  const transcript = {
    year: 2027,
    quarter: 1,
    callDate: 'Dec 17, 2026',
    wordCount: 10,
    turns: [
      { speaker: 'Operator', startSec: null, endSec: null, text: 'Hello, everyone.' },
      { speaker: 'Jane Sun', startSec: null, endSec: null, text: 'Thank you for joining.' }
    ]
  }
  const md = toMarkdown(transcript, { ticker: 'MU', url: 'https://example.test/x', source: 'stockanalysis' })
  assert.match(md, /时间戳：源页面未提供/)
  assert.match(md, /^\*\*Operator\*\*$/m, 'speaker line carries no fabricated timestamp')
  assert.doesNotMatch(md, /`\[\d{2}:\d{2}\]`/)

  const parsed = parseStoredMarkdown(md)
  assert.equal(parsed.sections[0].turns.length, 2)
  assert.equal(parsed.sections[0].turns[0].speaker, 'Operator')
  assert.equal(parsed.sections[0].turns[0].time, null)
  assert.equal(parsed.sections[0].turns[1].text, 'Thank you for joining.')

  const translated = toTranslatedMarkdown(parsed, {
    lang: 'zh',
    translations: ['大家好。', '谢谢参加。'],
    source: 'test'
  })
  assert.match(translated, /\*\*Operator\*\*\n\nHello, everyone\.\n\n\*\*Operator（中译）\*\*\n\n大家好。/)
  assert.equal(parseStoredMarkdown(translated).sections[0].turns.length, 2, 'translated labels are not mistaken for speakers')
})
