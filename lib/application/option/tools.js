/**
 * Option recommendation facade (L2 application): tool specifications.
 *
 * Plain descriptors (name / description / JSON parameters / run) that `index.js`
 * wraps with `defineTool`, so this module never imports the host tool runtime.
 * @module lib/application/option/tools
 */
import { listStrategies } from '../../domain/option/strategies.js'
import { chainPayload, runRecommendation, runsPayload, strategyCatalogPayload } from './routes.js'

// Derived from the registry so a new family never leaves this description stale:
// it is what the model reads to pick a strategy.
const FAMILY_TEXT = listStrategies()
  .map((strategy) => `${strategy.id} ${strategy.name}`)
  .join('、')

const RECOMMEND_DESCRIPTION =
  '期权交易组合推荐（凯利公式定仓）：根据标的、目标日目标价与信心指数，结合当前与近几日的期权量价数据，' +
  '给出经过流动性筛选、按凯利分数排序的期权组合建议（腿、最大盈亏、盈亏平衡、胜率、赔率、凯利比例、建议张数、期望收益）。' +
  `strategy 可选策略族：${FAMILY_TEXT}、classic（按 IV/HV 环境自动挑族）、all（全族并行统一排名）。` +
  'input 族必须提供 date/price/confidence；其余族可只给 ticker，价格与信心缺省时按无方向观点运行。' +
  '相同输入与相同的期权快照会复用已存结果，force=true 强制重算。'

export const OPTION_TOOL_SPECS = [
  {
    name: 'invest_option_strategies',
    description: `列出可用的期权推荐策略族（id / 名称 / 说明 / 默认参数 / 是否依赖用户输入）：${FAMILY_TEXT}、classic、all。`,
    output: 'Option strategy catalog with parameters',
    parameters: {},
    run: async (config) => strategyCatalogPayload(config)
  },
  {
    name: 'invest_option_chain',
    description:
      '采集或查询标的期权链与合约量价快照（来源 futu OpenD）。默认纯查询本地数据；build=true 缺失时采集，force=true 强制刷新。' +
      '返回到期日列表、选定的到期日、合约数与快照日期；contracts/quotes=true 时附带明细。',
    output: 'Option chain summary (expiries, selected expiry, contract/quote counts)',
    parameters: {
      ticker: { type: 'string', required: true, description: 'Bare ticker, e.g. AAPL / 00700 / 600519' },
      expiry: { type: 'string', description: 'Pin a specific expiry, YYYY-MM-DD (optional)' },
      date: { type: 'string', description: 'Target date used to pick the expiry, YYYY-MM-DD (optional)' },
      build: { type: 'boolean', description: 'Capture when local data is missing (default false)' },
      force: { type: 'boolean', description: 'Force a fresh capture from OpenD (default false)' },
      contracts: { type: 'boolean', description: 'Include the contract rows (default false)' },
      quotes: { type: 'boolean', description: 'Include the quote rows (default false)' }
    },
    run: async (config, args) => chainPayload(config, args)
  },
  {
    name: 'invest_option_recommend',
    description: RECOMMEND_DESCRIPTION,
    output: 'Kelly-ranked option combinations with sizing, payoff and probability metrics',
    parameters: {
      ticker: { type: 'string', required: true, description: 'Bare ticker, e.g. AAPL / 00700 / 600519' },
      date: { type: 'string', description: 'Target date, YYYY-MM-DD (required for strategy=input)' },
      price: { type: 'number', description: 'Expected underlying price on the target date' },
      confidence: {
        type: 'number',
        description: 'Confidence score 0-100 (90=very confident, 80=quite, 70=fairly, 60=low)'
      },
      capital: { type: 'number', description: 'Account capital for sizing (default from config)' },
      strategy: { type: 'string', description: 'Strategy family id, classic or all (default input)' },
      expiry: { type: 'string', description: 'Pin a specific expiry, YYYY-MM-DD (optional)' },
      force: { type: 'boolean', description: 'Recompute even when an identical stored run exists (default false)' }
    },
    run: async (config, args) => runRecommendation(config, args)
  },
  {
    name: 'invest_option_runs',
    description: '查询已保存的期权推荐结果：传 runId 取单次完整明细，或传 ticker 取该标的最近几次推荐摘要。',
    output: 'Stored option recommendation runs',
    parameters: {
      ticker: { type: 'string', description: 'Bare ticker, e.g. AAPL / 00700' },
      runId: { type: 'string', description: 'Run id, e.g. opt_0123456789abcdef' },
      limit: { type: 'number', description: 'Max runs to list (default 20)' }
    },
    run: async (config, args) => runsPayload(config, args)
  }
]
