/**
 * Trading-strategy facade (L2 application): tool specifications.
 *
 * Plain descriptors (name / description / JSON parameters / run) that `index.js`
 * wraps with `defineTool`, so this module never imports the host tool runtime.
 * @module lib/application/strategy/tools
 */
import { listStrategies } from '../../domain/strategy/registry.js'
import { explainStrategy } from './explain.js'
import { listStrategiesPayload, queryStrategies, runStrategy, strategyDetailPayload } from './routes.js'

// Derived from the registry so a new strategy never leaves these descriptions
// stale (they are what the model reads to pick a strategy).
const STRATEGY_NAMES = listStrategies()
  .map((strategy) => `${strategy.id} ${strategy.name}`)
  .join('、')

const RUN_DESCRIPTION =
  '回测交易策略：用日线数据回放买卖规则，输出收益、回撤、夏普、交易明细。' +
  '参数：ticker 标的、start/end 起止日期（YYYY-MM-DD）、capital 初始资金、' +
  `strategy 策略（${STRATEGY_NAMES}）、params JSON 调参（见 invest_strategy_detail）。` +
  '相同标的、区间、资金与参数会复用已存结果，force=true 强制重算。数据来自本地 futu OpenD 缓存（缺失时自动拉取）。'

export const STRATEGY_TOOL_SPECS = [
  {
    name: 'invest_strategy_list',
    description: `列出可回测的交易策略及其可调参数（默认值/取值范围）：${STRATEGY_NAMES}。`,
    output: 'Strategy catalog with parameter specs',
    parameters: {},
    run: async () => listStrategiesPayload()
  },
  {
    name: 'invest_strategy_detail',
    description: '查看单个交易策略的参数说明与默认值，例如 strategy=turtle。',
    output: 'One strategy with defaults and parameter specs',
    parameters: {
      strategy: { type: 'string', description: 'Strategy id, e.g. turtle (default turtle)' }
    },
    run: async (_config, args) => strategyDetailPayload(args.strategy ?? 'turtle')
  },
  {
    name: 'invest_strategy_run',
    description: RUN_DESCRIPTION,
    output: 'Backtest metrics, parameters, trades and warnings',
    parameters: {
      ticker: { type: 'string', required: true, description: 'Bare ticker, e.g. AAPL / 00700 / 600519' },
      start: { type: 'string', required: true, description: 'Window start, YYYY-MM-DD' },
      end: { type: 'string', required: true, description: 'Window end, YYYY-MM-DD' },
      capital: { type: 'number', description: 'Initial capital in the instrument currency (default from config)' },
      strategy: { type: 'string', description: 'Strategy id (default turtle)' },
      params: { type: 'string', description: 'JSON object string, e.g. {"entryPeriod":55,"riskPerUnitPct":0.5}' },
      force: { type: 'boolean', description: 'Recompute even when an identical stored run exists (default false)' },
      runId: {
        type: 'string',
        description: 'With force=true, recompute this stored run instead of passing every argument'
      }
    },
    run: async (config, args) => runStrategy(config, args)
  },
  {
    name: 'invest_strategy_query',
    description: '查询已保存的回测结果：传 runId 取单次完整明细，或传 ticker 取该标的最近几次回测摘要。',
    output: 'Stored backtest runs',
    parameters: {
      ticker: { type: 'string', description: 'Bare ticker, e.g. AAPL / 00700' },
      runId: { type: 'string', description: 'Run id, e.g. bt_0123456789abcdef' },
      limit: { type: 'number', description: 'Max runs to list (default 20, max 200)' }
    },
    run: async (config, args) => queryStrategies(config, args)
  },
  {
    name: 'invest_strategy_explain',
    description:
      '动作偏差分析：给定一个观察日和一个期望动作（buy 买入建仓 / add 加仓 / exit 卖出离场 / hold 持有不动），' +
      '在该日收盘回放各策略，逐策略对照「关键指标当前值 vs 规则阈值」，说明哪些条件没通过、为什么没执行期望动作，' +
      '并给出要让该策略执行这个动作需要修改的配置（参数名、当前值、建议值、配置位置）。' +
      'lookbackYears 可省略（默认取 config.strategy.explain.lookbackYears，回看窗口只为满足预热与持仓状态）。',
    output: 'Per-strategy indicator/threshold comparison, reasons and config suggestions for one date',
    parameters: {
      ticker: { type: 'string', required: true, description: 'Bare ticker, e.g. AAPL / 00700 / 600519' },
      date: { type: 'string', required: true, description: 'Observation date, YYYY-MM-DD (the diagnosis bar)' },
      action: {
        type: 'string',
        description: 'Expected action: buy (买入建仓, default) / add (加仓) / exit (卖出离场) / hold (持有不动)'
      },
      strategy: { type: 'string', description: 'Target strategy id (default turtle)' },
      params: { type: 'string', description: 'JSON object string overriding the target strategy parameters' },
      capital: { type: 'number', description: 'Initial capital in the instrument currency (default from config)' },
      lookbackYears: { type: 'number', description: 'History years replayed before the date (default 2)' }
    },
    run: async (config, args) => explainStrategy(config, args)
  }
]
