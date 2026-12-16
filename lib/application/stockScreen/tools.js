/**
 * Stock-screen tool specifications (L2). Plain descriptors consumed by index.js
 * and wrapped with defineTool; this module never imports the host tool runtime.
 * @module lib/application/stockScreen/tools
 */
import { fieldsPayload, runsPayload, screenPayload as screenRun } from './routes.js'

export const STOCK_SCREEN_TOOL_SPECS = [
  {
    name: 'invest_stock_screen',
    description:
      '条件选股（富途 OpenD get_stock_screen）：按市场与结构化 filters 筛选股票，可指定返回字段与排序。' +
      '每次实时查询并落一条 run，不做历史复用。filters 支持 simpleField/plate/simple/cumulative/financial/' +
      'indicatorPositional/indicatorPattern/featured/broker/klineShape/option；字段名可用 invest_stock_screen_fields 查询。' +
      '也可用 description 传入自然语言（如"港股市值大于100亿，按市值降序"），无法识别阈值会返回 needs_input。',
    output: 'Stock screen result: runId, allCount/count, normalized items and Markdown table',
    parameters: {
      description: { type: 'string', description: 'Natural-language screen description, e.g. 港股市值大于100亿，按市值降序' },
      market: { type: 'string', description: 'Market(s): HK / US / CN / SG, or a JSON array (default HK)' },
      filters: { type: 'array', description: 'Structured filter list; each item has type and type-specific fields' },
      retrieve: { type: 'array', description: 'Extra fields to return, e.g. ["simple.PE_TTM"] (CODE/NAME always added)' },
      sort: { type: 'array', description: 'Sorting: [{field:"simple.MARKET_CAP", direction:"DESC"}] (single object also accepted)' },
      plan: { type: 'object', additionalProperties: true, description: 'Full DSL plan (overrides market/filters/sort/retrieve)' },
      request: { type: 'object', additionalProperties: true, description: 'Advanced: ready-made sidecar request object' },
      pageFrom: { type: 'number', description: 'Page offset (default 0)' },
      pageCount: { type: 'number', description: 'Rows per page (default 50)' },
      allPages: { type: 'boolean', description: 'Fetch all pages up to maxPages/maxRecords (default false)' },
      title: { type: 'string', description: 'Report title' }
    },
    run: async (config, args) => screenRun(config, args)
  },
  {
    name: 'invest_stock_screen_fields',
    description:
      '列出条件选股可用的因子枚举（11+ 类，name/value/含义/单位约定），首次从 futu SDK 生成并缓存到工作区；' +
      '离线可查，refresh=true 强制重建。category 可传 SimpleProperty / Indicator / Period 等类名或 simple 等分类。',
    output: 'Stock screen factor catalog grouped by category',
    parameters: {
      category: { type: 'string', description: 'Catalog class/category filter, e.g. SimpleProperty / Indicator / simple' },
      query: { type: 'string', description: 'Keyword filter over enum names/comments' },
      refresh: { type: 'boolean', description: 'Force refresh the catalog cache (default false)' }
    },
    run: async (config, args) => fieldsPayload(config, args)
  },
  {
    name: 'invest_stock_screen_runs',
    description: '查询已保存的条件选股记录：runId 取单次完整明细；不带 runId 时按时间列出最近若干条摘要。',
    output: 'Stored stock-screen runs',
    parameters: {
      runId: { type: 'string', description: 'Run id, e.g. ss_0123456789abcdef' },
      limit: { type: 'number', description: 'Max runs to list (default 20)' }
    },
    run: async (config, args) => runsPayload(config, args)
  }
]
