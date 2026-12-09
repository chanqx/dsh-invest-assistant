# 交易策略领域设计方案与执行计划

- 版本：v0.51（P0–P4 已实施，P5 待真机验证）
- 日期：2026-12-04
- 目标仓库：`dsh-invest-assistant`（实施前 0.8.3，已升 0.9.0）
- 状态：P0 配置/存储、P1 K 线侧车、P2 引擎、P3 实验层、P4 门面（工具/CLI/Web/文档/架构测试）已完成并通过相关测试；P5 真实行情冒烟受本机会话沙箱限制未执行（见第 10 节）。

### 确认记录（2026-12-04）

| 决策 | 结论 |
| --- | --- |
| 分层落位 | 并入主仓四层（`lib/infra` / `lib/domain` / `lib/application` / `lib/interaction`），不新建顶层目录：K 线适配 → `lib/infra/futu/kline.js`，引擎与实验 → `lib/domain/strategy/`，门面 → `lib/application/strategy/`，CLI/Web/Markdown → `lib/interaction/` |
| 成交与成本 | 信号收盘产生、次日开盘成交；佣金 3bps、滑点 2bps、A 股卖出印花税 5bps |
| 首期范围 | 仅多头 + 海龟系统 1（20/10/2N/0.5N/4 单位）；系统 2 与做空只留配置位 |
| 门面范围 | 工具 + CLI + Web JSON API（不做新 UI 页面/图表） |
| 验证环境 | 本机 futu OpenD 可用，P5 用真实标的端到端验证 |

---

## 1. 目标与范围

### 1.1 目标

在插件内新增「交易策略」领域，按用户定义的 4 层组织，直接并入主仓既有的四层目录（`lib/` 下仍只有 `application/domain/infra/interaction`）：

| 用户定义的层 | 职责 | 落位（RANK） |
| --- | --- | --- |
| 基建层 infra | 从 futu OpenD 获取历史 K 线（指标原料），归一化入库 | `lib/infra/futu/kline.js`（4） |
| 策略引擎层 engine | 策略规则与信号：海龟交易法（首期），参数可配置 | `lib/domain/strategy/`（3） |
| 实验层 | 入参（资金量/标的/起止时间/策略参数）→ 应用策略的收益结果 | `lib/domain/strategy/backtest.js`（3，领域服务） |
| 门面层 | 路由、参数组装、结果渲染 | `lib/application/strategy/`（2）+ 注册到 `lib/interaction/{api,view}`（1） |

### 1.2 本期范围（Phase 1）

1. 日线 K 线（`K_DAY`）获取与本地缓存，支持前复权（`QFQ`，默认）与不复权（`NONE`）。
2. 海龟交易法单标的**多头**回测（系统 1：20 日突破 / 10 日退出 / 2N 止损 / 0.5N 加仓 / 最多 4 单位），全部可变指标走配置。
3. 回测运行记录持久化，同参数可复用、可复现；策略/实验/查询三组门面能力（工具 + CLI + Web JSON API）。
4. 与现有约定一致：仅 Node 标准库、无新增运行时依赖、SQLite 单库、三层配置覆盖。

### 1.3 非目标（本期不做）

- 不接实盘、不下单、不做组合/多标的资金分配。
- 不实现布林带均值回归、网格（预留注册表接口，后续按同一契约接入）。
- 不做参数寻优/网格搜索。
- 不做 Web 图表页面（Web 只提供 JSON API；Markdown 报告在工具/CLI 输出）。
- 不做分钟级/实时行情，不做融资融券、做空与杠杆。
- 不引入第三方运行时依赖或构建步骤。

---

## 2. 总体设计

### 2.1 目录结构与层级

交易策略不再自成切片，而是按职责并入主仓四层（原有 I/O 边界不变）：

```
lib/
├── infra/                          RANK 4（基建层）
│   └── futu/kline.js               OpenD K 线适配：复用 lib/infra/futu 的解释器/环境/子进程桥 + lib/infra/db
├── domain/strategy/                RANK 3（领域层）
│   ├── indicators.js               TR / ATR(Wilder|SMA) / Donchian（纯函数，无 IO）
│   ├── turtle.js / vsa.js           海龟、VSA 规则：入场/退出/止损/加仓/仓位
│   ├── trend.js / meanrev.js       趋势跟踪、均值回归规则
│   ├── livermore.js                利弗莫尔关键点规则：试探建仓 + 金字塔加码 + 快速止损
│   ├── volatility.js               波动率目标化（年化波动、目标股数）
│   ├── simulator.js                撮合、现金账户、费用、权益曲线
│   ├── metrics.js                  绩效指标（累计/年化/波动/Sharpe/回撤/胜率/盈亏比/暴露度）
│   ├── periods.js / registry.js    报告期间、策略注册表与参数校验
│   └── backtest.js                 query / build / forceBuild：取数 → 引擎 → 指标 → 复用/落库
├── application/strategy/           RANK 2（业务层，参数组装与结果信封）
│   ├── tools.js                    listStrategies / runStrategy / queryRuns（供 index.js 注册）
│   ├── routes.js                   Web 路由处理（供 webApi.js 挂载）
│   └── params.js                   入参解析与 run/query 参数组装
└── interaction/                    RANK 1（交互层）
    ├── api/cli.js                  strategy-list / -detail / -run / -query 命令
    ├── api/webApi.js               挂载 4 条 strategy 路由
    └── view/backtestMarkdown.js    Markdown 渲染（沿用仓库「渲染只在 interaction」的约定）
```

共享能力继续复用：`lib/infra/futu/{env,client}.js`（解释器探测、OpenD 环境、子进程桥）、`lib/infra/db/`（存储）、`lib/infra/base/{config,util}.js`（配置、代码归一化）。

### 2.2 依赖规则（架构测试扩展）

现有规则不变：`lib/` 顶层只允许 `application/domain/infra/interaction`，依赖只能向下。策略并入后沿用同一套 RANK，只补两条更细的约束：

- `lib/` 顶层**不新增** `strategy` 目录；策略代码按职责落在四层之内。
- `lib/domain/strategy/` 的纯计算模块（`indicators`、`turtle`、`vsa`、`trend`、`meanrev`、`livermore`、`volatility`、`simulator`、`metrics`、`periods`、`registry`）只允许 `node:*` 与同目录的纯计算模块（保持纯函数、可单测）。
- `lib/domain/strategy/backtest.js` 是唯一可触达 `lib/infra/` 的模块，且必须导出 `query` / `build` / `forceBuild` 三角色（与现有领域生命周期一致）。
- 这是**有意的架构收敛**，不是绕过：`tests/architecture-layers.test.js` 同时断言顶层目录白名单、纯模块白名单与生命周期导出。

### 2.3 调用链（一次回测）

```
invest_strategy_run(ticker, startDate, endDate, capital, params, ...)
  └─ L1 index.js: Schema 参数 → lib/application/strategy/tools.js#runStrategy(config, args)
       └─ lib/domain/strategy/backtest.js#build(config, req, {store, klineProvider})
            ├─ createStore(config)（自有则 finally closeStore）
            ├─ registry.getStrategy('turtle') → 合并参数 + validate
            ├─ lib/infra/futu/kline.js: 缓存命中？→ store.listKlines
            │      └─ 未命中/过期/refreshData → scripts/fetch_kline_json.py → store.upsertKlines
            ├─ simulator.js: bars + strategy + capital + costs → trades/equity
            ├─ metrics.js: equity → 绩效（策略 vs 买入持有）
            └─ 计算 paramsHash/dataHash → 复用或写 fin_backtest_run → 返回结构化结果（无 Markdown）
  └─ L1 index.js: lib/interaction/view/backtestMarkdown.js#renderReport(result) → markdown
```

关键约束：引擎不取数、不落库、不渲染；`lib/domain/strategy/backtest.js` 是唯一编排点；L2 只做参数组装与结果信封，L1 只做路由、CLI 分发与渲染。

### 2.4 新增与修改文件

新增：

```
config/strategy.json
scripts/fetch_kline_json.py
lib/infra/futu/kline.js
lib/domain/strategy/{indicators,turtle,vsa,trend,meanrev,livermore,volatility,simulator,metrics,periods,registry,backtest}.js
lib/application/strategy/{params,routes,tools}.js
lib/interaction/view/backtestMarkdown.js
docs/trading-strategy-design.md
tests/{strategy-indicators,strategy-turtle,strategy-simulator,strategy-metrics}.test.js
tests/{strategy-store,strategy-backtest,kline,strategy-facade}.test.js
tests/python/test_fetch_kline_py.py
```

修改：

```
index.js                                  # 注册 3 个 invest_strategy_* 工具
lib/infra/base/config.js                  # DEFAULTS.strategy + 读取 config/strategy.json + configSource
lib/infra/db/schema.js                    # fin_kline / fin_backtest_run
lib/infra/db/sqlite.js、mysql.js、store.js # 新表读写方法（两方言 + typedef）
lib/interaction/api/webApi.js             # 挂载 4 条 strategy 路由
lib/interaction/api/cli.js                # strategy-list / strategy-run / strategy-query
tests/architecture-layers.test.js         # 顶层四层白名单、纯模块白名单、生命周期导出
README.md、skills/invest-assistant/SKILL.md # 工具表与工作流
package.json                              # 版本 0.9.0
```

### 2.5 新增能力的落位对照（CLAUDE.md 7.2）

| 要加的东西 | 本期落位 |
| --- | --- |
| 新工具 | `index.js` toolDefs（实现委托 `lib/application/strategy/tools.js`） |
| 新领域能力 | `lib/domain/strategy/backtest.js`（query/build/forceBuild）+ 架构测试断言 |
| 新数据源 | `lib/infra/futu/kline.js`（与 `env`/`client` 同目录，复用共享基建） |
| 新可调参数 | `config/strategy.json` + `lib/infra/base/config.js` 的 `DEFAULTS.strategy` |
| 新表 | `lib/infra/db/schema.js`（单一声明，两方言） |
| 新视图 | `lib/interaction/view/backtestMarkdown.js` |

---

## 3. 基建层设计（infra：行情/指标获取）

### 3.1 数据来源

唯一实时来源：futu OpenD `request_history_kline`。

```python
request_history_kline(code, start='2015-01-01', end='2025-01-01',
                      ktype=KLType.K_DAY, autype=AuType.QFQ,
                      fields=[KL_FIELD.ALL], max_count=1000, page_req_key=None)
# 返回 (ret, data: DataFrame | err, page_req_key)
```

- `code` 复用 `lib/infra/base/util.js` 的 `toDataSourceCode()`：`US.AAPL` / `HK.00700` / `SH.600519` / `SZ.000001`。
- 字段：`time_key, open, close, high, low, volume, turnover, change_rate, last_close`。
- 分页：首请求 `page_req_key=None`，后续带上页返回的 key，直到为 `None`；`max_count=1000`。
- 限频：富途历史 K 线约 30 次/30 秒，页间 sleep（默认 350ms，可配）。
- 复权：默认 `QFQ`；提供 `NONE` 用于核对原始价格。

### 3.2 Python 侧车契约：`scripts/fetch_kline_json.py`

与 `fetch_statements_json.py` 同形状（便于复用 `runFutuScript` / `readScriptOutput`）：

```
用法：
  python scripts/fetch_kline_json.py US.AAPL --start 2015-01-01 --end 2025-01-01 \
      [--ktype K_DAY] [--autype QFQ] [--max-count 1000] [--page-delay-ms 350] [--output PATH]
```

- `start` / `end` **必填**（按显式窗口取数，不启用接口的隐式 365 天行为）。
- 数据文件原子写（tmp + rename），默认 `<workspace>/temp/kline/<code>_<start>_<end>.json`。
- stdout **最后一行**输出单个 JSON：

```json
{"status":"ok","code":"US.AAPL","market":"US","ktype":"K_DAY","autype":"QFQ",
 "start":"2015-01-01","end":"2025-01-01","count":2516,"pages":3,
 "output":"<abs path>","errors":[]}
```

- 数据文件结构：

```json
{"code":"US.AAPL","market":"US","ktype":"K_DAY","autype":"QFQ",
 "start":"2015-01-01","end":"2025-01-01","fetchedAt":"2026-12-04T12:00:00Z",
 "bars":[{"time_key":"2015-01-02 00:00:00","open":109.33,"close":109.33,
          "high":111.44,"low":108.23,"volume":53204600,"turnover":0,
          "change_rate":0.0,"last_close":109.33}]}
```

- 退出码：`0` 全部成功；`1` 部分页失败但有数据（`status=partial`）；`2` 失败（OpenD 未连接/鉴权/参数错误），带中文 `hint` 指向 `invest_env_check`。
- `import futu` 放在 `main()` 内，保证纯辅助函数可被 unittest 直接导入（与 statements 脚本一致）。

### 3.3 JS 适配器：`lib/infra/futu/kline.js`

```js
export const KLINE_SCRIPT = path.join(PACKAGE_ROOT, 'scripts', 'fetch_kline_json.py')

/**
 * @param {{ticker:string, start:string, end:string, ktype?:string,
 *          autype?:string, config:object, timeoutMs?:number}} input
 * @returns {Promise<{bars:Array, meta:{code,market,ktype,autype,start,end,count,pages,fetchedAt,errors}}>}
 */
export async function fetchKline({ ticker, start, end, ktype, autype, config, timeoutMs })
```

- 复用 `lib/infra/futu/env.js` 的 `resolveFutuInterpreter` + `futuChildEnv`，以及 `lib/infra/futu/client.js` 的 `runFutuScript`（超时/maxBuffer/部分输出处理）；不重复实现环境探测。
- 本地先校验（日期、`start < end`、`autype ∈ {QFQ,NONE}`、窗口 ≤ `backtest.maxWindowYears`），再起子进程。
- 失败抛 `Error`，`err.code ∈ {kline_unavailable, kline_invalid_range, kline_empty, futu_unavailable}`；上层转中文提示，不抛裸 traceback。

### 3.4 落库：`fin_kline`

- 唯一键 `(ticker, ktype, autype, time_key)`；sqlite/mysql 各自 `ON CONFLICT DO UPDATE` 实现。
- 索引 `(ticker, trade_date)` 支撑窗口查询。
- 存储方法（两方言都要实现）：
  - `upsertKlines(ticker, market, ktype, autype, bars)` → `{inserted, updated}`
  - `listKlines(ticker, { start, end, ktype, autype })` → 升序 bars
  - `countKlines(ticker, { start, end, ktype, autype })`
- 读出的 bar 归一化为 `{date, time, open, high, low, close, volume, turnover, changeRate, lastClose}`（原始价格，非百万）。

### 3.5 缓存、幂等与复权

- 缓存命中：本地覆盖 `[start, end]` 且 `updated_at` 距今 ≤ `kline.maxAgeDays`（默认 7 天）。
- 缺口/过期：重新拉取整个窗口并 upsert（不做逐页补洞）。
- `refreshData/force`：强制重拉（除权后 QFQ 历史值会整体变化）。
- 每次运行把实际 bars 的摘要哈希写入 `fin_backtest_run.data_hash`；本地数据变化 → hash 变化 → 自动重算而非复用旧结果。

---

## 4. 策略引擎层设计（`lib/domain/strategy/`）

### 4.1 抽象

```js
/** @typedef {Object} Bar
 *  @property {string} date 'YYYY-MM-DD'
 *  @property {number} open/high/low/close/volume */

/** @typedef {Object} Signal
 *  @property {'enter'|'add'|'exit'|'none'} type
 *  @property {string} reason   例：'breakout_20' / 'exit_10' / 'stop_2n'
 *  @property {number} [atr]    信号当根 bar 的 ATR，供撮合层计算止损 */

/** @typedef {Object} Strategy
 *  @property {string} id
 *  @property {number} warmupBars
 *  @property {(params:object)=>void} validate
 *  @property {(ctx:{i:number, bars:Bar[], position:Position, params:object})=>Signal} evaluate
 */
```

- `evaluate(i)` **只能读 `bars[0..i]`**；撮合在 `i+1` 开盘执行 → 结构上杜绝未来函数。
- 引擎不感知资金、成本、手数；仓位计算与撮合在 `simulator.js`，策略只表达意图。

### 4.2 指标库 `lib/domain/strategy/indicators.js`

- `trueRange(bar, prevClose)`：`max(high-low, |high-prevClose|, |low-prevClose|)`
- `atr(bars, period, method='wilder')`：Wilder 平滑（首值取前 `period` 根 TR 的 SMA），`method='sma'` 可切换。
- `donchian(bars, period)`：`upper[i]=max(high[i-period..i-1])`、`lower[i]=min(low[i-period..i-1])`，**不含当根**。
- 返回与 `bars` 等长数组，预热期 `null`；纯函数、无 IO。

### 4.3 海龟交易法规则（精确定义）

参数（全部可配置，默认值来自 `config/strategy.json`）：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `entryPeriod` | 20 | 系统 1 入场通道（日） |
| `exitPeriod` | 10 | 系统 1 退出通道（日） |
| `atrPeriod` | 20 | N 值（ATR）周期 |
| `atrMethod` | `wilder` | `wilder` / `sma` |
| `stopAtrMultiple` | 2 | 止损距离 = 2N |
| `riskPerUnitPct` | 1 | 每单位在 1N 波动上的风险占权益 % |
| `maxUnits` | 4 | 最大单位数 |
| `addOnAtrMultiple` | 0.5 | 加仓间隔 = 0.5N |
| `stopMode` | `last_entry` | 全仓止损锚定最近一次加仓价 / 每单位独立 |
| `entryTrigger` | `close` | `close`（收盘突破，次日开盘成交）/ `touch`（盘中触及） |
| `exitTrigger` | `touch` | `touch`（最低价触及 10 日低点）/ `close`（收盘跌破） |
| `volumeConfirm` | true | 要求突破放量（见下方量能规则） |
| `volumePeriod` | 20 | 量能基准均线周期（日） |
| `volumeMultiple` | 1 | 突破放量下限（量比；1.0 表示不缩量即可） |
| `allowShort` | false | 本期固定 false（参数校验拒绝 true） |
| `system2.enabled` | false | 系统 2（55/20）预留，可开启但只做多头、同仓位规则 |
| `system2.entryPeriod/exitPeriod` | 55 / 20 | 系统 2 参数 |

规则（`i` 为评估当根，成交在 `i+1` 开盘）：

1. **入场（系统 1）**：空仓且 `close[i] > upper(20)[i]` → `enter`，止损价 `fill - 2N[i]`。
2. **入场（系统 2，可选）**：空仓且 `close[i] > upper(55)[i]` → `enter`（与系统 1 同仓时不重复开仓）。
3. **量能确认**（`volumeConfirm=true` 时对 1、2 追加）：设 `baseline[i] = mean(volume[i-period .. i-1])`，即**前 period 根**、不含当根；要求 `volume[i] >= volumeMultiple * baseline[i]`，否则该突破视为假突破、不入场。基准不含当根是刻意的：若把当根计入均线，放量会把分母抬高，量比自我稀释，阈值在大成交下几乎不可能成立；这也与 A 股「量比」的通行口径一致。`baseline[i]` 为 `null`（预热不足）或 `volume` 非有限数时一律不放行——缺数据不等于满足条件。
4. **退出**：持多仓且 `low[i] < lower(10)[i]`（`exitTrigger=touch`）或 `close[i] < lower(10)[i]`（`close`）→ `exit` 全部单位。退出通道**不**加量能确认：离场条件越敏感越好，加上量能会把止损拖后。
5. **止损**：持多仓且 `low[i] <= stopPrice` → 全部单位止损。成交价：`open[i+1] <= stopPrice ? open[i+1] : stopPrice`（跳空按开盘）。
6. **加仓**：持多仓、`units < maxUnits`、`close[i] >= lastFill + 0.5N[i]` → `add` 1 单位，新止损 `fill - 2N[i]`；`stopMode=last_entry` 时全仓止损上移。加仓同样不受量能确认约束（原版海龟也不对加仓做量能过滤）。
7. **单位规模**：`shares = floor(equity * riskPerUnitPct/100 / N[i] / lotSize) * lotSize`；受可用现金约束（不加杠杆），不足 1 手则跳过并记 `warnings`。
8. **优先级**（同一根 bar）：止损 > 退出 > 加仓 > 入场。
9. **预热**：`warmup = max(entryPeriod, exitPeriod, atrPeriod [, volumePeriod]) + 1`，开启量能确认时把 `volumePeriod` 并入。

简化声明（写入报告风险提示）：日线近似、盘中路径未知；成交按次日开盘 + 滑点；不建模涨跌停/停牌撮合失败（缺 bar 直接跳过，持仓按最近收盘估值）。

### 4.3b VSA 量价分析规则（精确定义）

VSA（Volume Spread Analysis，Tom Williams）是威科夫方法的量化实现：不做区间状态机，而是对**每一根 bar** 计算三个相对度量，再用它们组合判定供需。

```
spread   = high − low                       （当根价差）
closePos = (close − low) / spread           （收盘在当根区间中的位置，0=最低、1=最高）
relSpread = spread / 均幅(N=spreadPeriod)   （相对价差）
volRatio  = volume / 均量(N=volumePeriod)   （相对成交量）
```

关键设计选择：**所有判定都是相对当根自身的度量**，不存在“滚动支撑/阻力”这类会在持仓期间悄悄刷新的锚点。这正是威科夫版本失败的原因所在（见下方“设计取舍”），VSA 从规则形态上消除了它。

参数（全部可配置，默认值来自 `config/strategy.json` 的 `strategies.vsa`）：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `atrPeriod` / `atrMethod` | 20 / `wilder` | ATR 周期与算法，用于止损与追踪止盈 |
| `spreadPeriod` | 20 | 均幅周期（相对价差的分母） |
| `volumePeriod` | 20 | 均量周期（相对成交量的分母） |
| `closeLookback` | 20 | 前 N 根的高低点，用于判定“新低/新高” |
| `trendPeriod` | 50 | 趋势过滤均线周期 |
| `entries` | `either` | `test`（No Supply：下跌 + 窄幅 + 缩量 + 收盘偏强）/ `stopping`（放量止跌）/ `either` |
| `narrowSpreadRatio` | 0.8 | 窄幅判定：`relSpread ≤ 该值` |
| `wideSpreadMultiple` | 1.5 | 宽幅判定：`relSpread ≥ 该值` |
| `noSupplyVolumeRatio` | 0.7 | 缩量判定：`volRatio ≤ 该值` |
| `ultraVolumeMultiple` | 2 | 超量判定：`volRatio ≥ 该值` |
| `closeUpperFraction` | 0.6 | 收盘强势线：`closePos ≥ 该值` |
| `closeLowerFraction` | 0.4 | 收盘弱势线：`closePos ≤ 该值` |
| `testTolerancePct` | 0.5 | 回测前低的容差（%），仅在 `requireSupportTouch` 为真时生效 |
| `requireSupportTouch` | false | 是否要求入场同时回测前低（实测与窄幅缩量叠加后信号过稀，故默认关闭） |
| `requireTrend` | true | 入场要求 `close > 趋势均线` |
| `stopAtrMultiple` | 2 | 无信号低点时的备用止损 = 入场价 − 2N |
| `stopBufferAtr` | 0.25 | 信号根低点下方缓冲（N 的倍数） |
| `riskCapAtrMultiple` | 3 | 风险距离上限：止损不高于入场价 − 3N |
| `riskPerUnitPct` | 1 | 风险预算占权益 % |
| `maxPositionPct` | 25 | 单标的仓位上限（占权益 %） |
| `exitAtrMultiple` | 3 | 自入场后最高收盘价回撤 N 倍 ATR 离场 |
| `exitOnNoDemand` | true | 无量上涨离场 |
| `exitOnUpthrust` | true | 上冲回落离场 |
| `upthrustVolumeRatio` | 1.5 | 上冲回落的放量下限（量比）：只突破前高但无量不算供给出现 |
| `exitOnClimax` | true | 买入高潮离场 |
| `minHoldBars` | 3 | VSA 类离场的最短持有日数（追踪止损不受此限制） |

规则（`i` 为评估当根，成交在 `i+1` 开盘）：

1. **入场 · Test**（`entries` 含 `test`）：当根为阴线、最低价触及 `priorLow × (1+容差)` 但收盘仍在 `priorLow` 之上，且 `窄幅 && 缩量 && closePos ≥ closeUpperFraction`。语义：价格回到前低，供给没有出现。
2. **入场 · Stopping Volume**（`entries` 含 `stopping`）：当根**创新低**（`low < priorLow`），且 `宽幅 && 超量 && closePos ≥ closeUpperFraction`。语义：卖方砸出新低但被买方吸收。
3. **趋势过滤**：`requireTrend` 为真时，入场还要求 `close > trend`（`trendPeriod` 均线）。
4. **止损**：信号根 `low − stopBufferAtr × N`，并以 `entry − riskCapAtrMultiple × N` 为下限。
5. **仓位**：`min(风险预算 ÷ 每股风险, maxPositionPct × 权益 ÷ 价格, 现金 ÷ 价格)`，按每手向下取整；VSA 不做金字塔加仓（`addLevel` 返回 `Infinity`）。
6. **离场优先级**：追踪止损（最高收盘 − `exitAtrMultiple` N）> 最短持有期 > 无量上涨 > 上冲回落 > 买入高潮。
   - **No Demand**：阳线 + 窄幅 + 缩量 + `closePos ≤ closeLowerFraction`（上涨没有专业买盘配合）
   - **Upthrust**：`high > priorHigh` 但 `closePos ≤ closeLowerFraction`（突破被供给压回）
   - **Buying Climax**：阳线 + 宽幅 + 超量但 `closePos < closeUpperFraction`（巨量推不动收盘）

设计取舍（承接威科夫版本的教训）：

- 初版威科夫引擎用**滚动**区间支撑判定“跌破支撑”。该条件在实践中永不触发（例：00700 在 260 元时，滚动 40 日支撑仍是 173），而滚动阻力始终是最新 40 日新高，导致“入场次日即上冲回落”的 1 日翻转。
- 曾用“锁定入场区间 + `minHoldBars`”修补，但根因是**规则形态依赖了会在持仓期间漂移的锚点**。VSA 改为逐根相对度量后，所有判定只依赖当根与固定窗口的历史（`priorLow/priorHigh/均幅/均量`），不存在“区间被刷新”的失效模式，`minHoldBars` 因此从 5 降到 3，只作为噪声缓冲而非补丁。
- 代价是 VSA 更“碎”：它给出的是逐根供需读数，而不是“处于吸筹/派发阶段”的宏观判断。这是可回测性的必要代价。

已知局限：VSA 信号稀疏且高度依赖成交量质量，日线级别的 `volume` 无法区分盘中主动买卖；`entries` 单选时样本量可能低到十几笔，收益指标置信区间宽；不应把该策略的收益与满仓趋势策略直接对比，需同时看暴露度与 alpha。

### 4.3c 趋势跟踪规则（`trend.js`）

三种口径由 `mode` 选择，共用同一套风险控制与离场机制：

| mode | 入场 | 离场 |
| --- | --- | --- |
| `dual_ma` | 快均线（`fastPeriod`，默认 50）> 慢均线（`slowPeriod`，默认 200） | 快均线 < 慢均线 |
| `tsmom` | `close > close[index − tsmomPeriod]`（默认 252 ≈ 12 个月） | 该回看收益转负 |
| `both` | 两者同时成立（显著减少震荡市假信号） | 任一失效 |

- 条件式信号（非事件式）：只要趋势仍在，下一根就会再次给出入场信号，被止损打掉后可在趋势延续时重新进场。
- 风险控制两段：① `sizeUnit` = min(风险预算 ÷ (`stopAtrMultiple` × N), `maxPositionPct` × 权益 ÷ 价格, 现金 ÷ 价格)，按 lot 取整；② 可选吊灯移动止损 `trailingAtrMultiple`（0 关闭）——离场判定时先用当根收盘更新持仓期最高收盘价，再判断 `close < highestClose − k × N`。
- 无金字塔加仓（`addLevel` 返回 `Infinity`），`prepare` 预热 `max(slowPeriod, tsmomPeriod, atrPeriod) + 1`。
- 工程取舍：TSMOM 用**日线单标的符号规则**近似 12 个月动量（Moskowitz/Ooi/Pedersen 的原式为月度截面），因此不等价于论文口径——它保留“趋势为正是多头前提”的内核，但去掉了截面排序与波动率标准化。

### 4.3d 均值回归规则（`meanrev.js`）

| mode | 入场 |
| --- | --- |
| `bollinger` | `close < 均线(bandPeriod) − bandMultiple × 总体标准差(bandPeriod)` |
| `rsi2` | `RSI(rsiPeriod) ≤ rsiEntry`（Connors 口径：RSI(2) < 10） |
| `either` | 任一成立（布林带优先记账） |

- 趋势过滤：`requireUptrend` 为真（默认）时，入场还要求 `close > sma(trendPeriod)`。这是 Connors 原始结论的前提——只买上升趋势内的急跌，否则会在下跌趋势里持续接刀。
- 离场三选一由 `exitMode` 决定：`middle`（回到中轨，默认）/ `opposite`（RSI ≥ `rsiExit`）/ `either`；另有 `maxHoldBars` 时间止损（默认 10 根，均值回归若迟迟不回归即视为判断失败）与 `stopAtrMultiple` 灾难止损。
- 无加仓，`prepare` 预热 `max(bandPeriod, rsiPeriod + 1, trendPeriod, atrPeriod) + 1`。`stddev` 用**总体**标准差（÷N 而非 ÷N−1），与常见布林带实现一致。

### 4.3e 利弗莫尔关键点规则（`livermore.js`）

完整设计见 [livermore-strategy-design.md](./livermore-strategy-design.md)。与既有四条规则的差异只在三处：

- **多单位金字塔**：闭包在 `stopLevel` 里累计 `units`（`simulator` 每次买入后必调它一次），首仓 = 满仓规模 × `probeFraction`，第 k 次加码 = 满仓规模 × `addScale^k`，规模严格递减，加码价永远高于上一单位成交价。
- **入场前就有否决权**：10% 规则落在 `entrySignal` 的最后一关（`stopAtrMultiple × N / close > maxLossPct/100` → 返回 `null`），宁可错过而不放宽止损；`simulator` 不会为「无信号」写 warnings。
- **出场关键点在信号当根冻结**：`state.exitKeyPoint = priorLow[i]`，之后不再滚动刷新，避免「滚动支撑被抬高」导致次日翻转（VSA 修过的同类缺陷）。

### 4.3f 波动率目标化（`volatility.js`，turtle / vsa / livermore 可选）

- `annualizedVolPct(atr, price) = atr / price × √252 × 100`：用 ATR 作为日波动代理（比收益率标准差更贴近“每根 K 线的正常振幅”）。
- `volTargetShares`：`杠杆 = 目标波动 ÷ 已实现波动`，`名义 = min(权益 × 杠杆, 权益 × maxPositionPct/100)`，再与现金上限取小、按 lot 向下取整。
- 开关：`volTargetPct > 0` 时 `sizeUnit` 短路到 `volTargetShares`，否则沿用各策略原有的 ATR 风险预算口径。默认 0（关闭），保证既有回测结果与缓存命中不受影响。
- 取舍：这是**仓位层**的改动，不改变任何入场/离场规则，因此可以与任意策略组合；但它只调节名义敞口，不做真实杠杆（上限受 `maxPositionPct` 约束）。

### 4.3g 52 周新高动量规则（`high52.js`）

George-Hwang（「52 周新高」）结论：股价接近 52 周新高后仍倾向继续跑赢，因为过去价格成为锚，持有者不愿卖、做空者不敢空。落成日线纯多头规则：

- **入场**：收盘价突破前 `lookbackPeriod` 根（默认 252，一个交易年）的最高价。`priorHigh` 只看当根之前，避免「当根自己的高点算进基准」这种自证式突破。
  - `requireMomentum`：同时要求收盘 > `tsmomPeriod` 日前收盘（时序动量），这是双确认版本——新高 **且** 过去一年仍为正收益。
  - `volumeConfirm`：当根量 ≥ 前 `volumePeriod` 日均量 × `volumeMultiple`（基准不含当根），拒绝薄量突破。
- **离场**：收盘跌破 `exitMaPeriod` 均线（默认 50 日）——「价格领先」这条论点结束。可选 `trailingAtrMultiple > 0` 时改用吊灯止损（自建仓后最高收盘回撤 N 倍 ATR），此时均线离场被短路。
- **止损与仓位**：保护性止损 = 入场价 − `stopAtrMultiple` × ATR；头寸 = 风险预算 ÷ 止损距离，再受 `maxPositionPct`、现金与每手股数约束。
- **不加仓**：`addLevel()` 返回 `Infinity`，多头单笔。
- **未实现的部分**：横截面相对动量（Antonacci 双动量的另一半）需要多标的排名，单标的回测没有横截面，故不做；`requireMomentum` 只覆盖时序那一半。

`explain.js` 的四处按 id 分支中，`snapshotRows` / `entryGates` / `exitGates` 各加 high52 分支（`new_high`、可选的 `momentum` 与 `volume`、`exit_ma` 与可选的 `trailing`），`addGates` 走「不支持加仓」默认分支。
### 4.3h VCP 波动收缩规则（`vcp.js`）

米内尔维尼（Minervini）的 volatility contraction pattern：一个基底由若干次回撤构成，**后一次回撤必须比前一次更浅**，量能随之萎缩，最后以放量突破最后一次收缩的高点收尾。收窄本身就是信息——供给在被吸收，所以更小的卖压就能让价格停止下跌，最后一次收缩是最紧的弹簧。

- **摆动点**：`buildPivots` 用 `reversalPct`（默认 3%）的 zigzag 识别高低点，每个枢轴带 `confirmedAt`（自该点回落/反弹超过阈值、从而**可被确认**的那一根）。`contractionsAt(pivots, index, params)` 只返回 `confirmedAt <= index` 的枢轴，规则因此看不到当时还不存在的枢轴——不存在未来数据。
- **入场六道门**：
  1. 第二阶段模板：收盘 > `trendPeriod`（默认 200）均线，且均线高于 `trendSlopeBars`（默认 20）根前；
  2. 距 52 周高点不超过 `maxFromHighPct`（默认 25%）；
  3. 基底窗口 `baseLookback`（默认 120）内至少 `minContractions`（默认 2）次收缩；
  4. 每次收缩深度 ≤ 前一次的 `contractionRatio`（默认 0.8），且单次 ≤ `maxBaseDepthPct`（默认 35%）；
  5. 缩量：`dryUpPeriod`（10）日均量 / `volumePeriod`（50）日均量 ≤ `dryUpRatio`（0.8）；
  6. 收盘 > 最后一次收缩的高点，且当根量比 ≥ `breakoutVolumeMultiple`（1.5）。
- **离场三条**：收盘跌破 `exitMaPeriod`（50）均线；收盘跌破**入场时冻结的最后一次收缩低点**（形态论点失效）；`trailingAtrMultiple > 0` 时的吊灯止损。
- **止损与仓位**：保护性止损 = 入场价 − `stopAtrMultiple`（默认 2）× ATR；头寸按风险预算 `riskPerUnitPct` 反推，受 `maxPositionPct` 与每手股数约束。
- **不加仓**：`addLevel()` 返回 `Infinity`，多头单笔。
- **稀疏性**：形态成立要求 2–4 次逐次收窄的回撤全部走完，样本期短的标的可能零笔成交——这是设计意图，不是参数错误。

`explain.js` 的四处按 id 分支中，`snapshotRows`（趋势均线 / 52 周最高 / 已确认收缩次数 / 最后一次收缩深度与高点 / 缩量比 / 量比）、`entryGates`（`warmup` / `uptrend` / `near_high` / `contractions` / `shrinking` / `dry_up` / `breakout` / `volume`）、`exitGates`（`exit_ma` / `base_low` / `trailing`）各加 vcp 分支，`addGates` 走「不支持加仓」默认分支。

### 4.4 撮合与成本 `simulator.js`

```js
export function simulate({ bars, strategy, params, capital, costs, lotSize, allowShort })
// → { trades, equity, units, warnings, exposureBars }
```

- 成交价：买入 `open*(1+slippageBps/1e4)`，卖出 `open*(1-slippageBps/1e4)`。
- 费用：佣金 `max(minCommission, notional*commissionBps/1e4)` 双边；印花税 `notional*stampDutyBps/1e4` 仅卖出（默认 CN 5bps，HK/US 0）。
- 现金账户、无杠杆；每日收盘按 close 计权益 → `equity[] = {date, equity, drawdownPct}`。
- 交易按「回合」聚合：开仓日/均价、加仓列表、平仓日/价、数量、盈亏（含费用）、平仓原因、持仓天数。
- 恒等式（单测断言，容差 1e-6）：`Σ已平仓盈亏 + 末笔浮盈 = equity[last] - capital`。

### 4.5 绩效指标 `metrics.js`

```js
export function performance(equity, trades, { riskFreeRatePct, tradingDaysPerYear, capital })
// → { totalReturnPct, cagrPct, annualVolPct, sharpe, maxDrawdownPct,
//     maxDrawdownFrom, maxDrawdownTo, longestDrawdownBars,
//     winRatePct, profitFactor, tradeCount, avgHoldingDays, exposurePct }
```

公式（报告明示）：

- 累计收益 `E_n/E_0 - 1`；年化 `(E_n/E_0)^(252/n) - 1`
- 年化波动 `std(日收益)*sqrt(252)`；Sharpe `(mean(日收益 - rf/252)/std(日收益))*sqrt(252)`
- 最大回撤 `max(1 - E_t / cummax(E))`，记录起止日期与最长回撤 bar 数
- 胜率 = 盈利回合 / 已平仓回合；盈亏比 = 总盈利 / |总亏损|
- 暴露度 = 持仓 bar 数 / 总 bar 数
- 基准：同标的买入持有（首个可交易 bar 开盘买入、期末收盘卖出、同费率），同口径指标与超额收益。

补充两个派生指标（`metrics.js`）：

- **波动拖累** `volatilityDragPct = 算术年化收益 − CAGR`（不小于 0）：几何收益低于算术收益的部分，回答「波动吃掉了多少年化」。
- **Kelly 建议仓位** `kelly = { fraction, halfFraction, hitRatePct, payoffRatio, trades, note }`：`f* = p − q/b`，`p` 为胜率、`b = 平均盈利% / |平均亏损%|`。样本退化时不编数字——无已完成交易、没有亏损单（赔率无穷）、没有盈利单（`f*` 为负）三种情形分别返回 `available:false` 或 `fraction:0`，并在 `note` 里说明原因；正常情形固定提示样本量与外推风险，实务取半凯利以下。

### 4.5b 分周期切片 `periods.js`

```js
export const PERIOD_GRAINS = ['quarter', 'half', 'year']
export function normalizeGrain(grain)            // 'q' | 'H1' | 'FY' … → quarter / half / year，未知值抛错
export function periodKeyOf(date, grain)         // '2024Q1' / '2024H1' / 'FY2024'
export function computePeriodMetrics({ equity, roundTrips, capital, grain, riskFreeRatePct, tradingDaysPerYear })
// → { grain, periods:[{ period, startDate, endDate, tradingDays, returnPct, maxDrawdownPct,
//                       exposurePct, sharpe, annualVolPct, tradeCount, winRatePct, pnl, endEquity }],
//     totals:{ returnPct, tradeCount, periodCount }, warnings }
```

口径（页面「分周期表现」表即此结果）：

- 期间收益以**上一期末权益**为基（首段用初始资金），因此各段收益可串联回总收益；
- 期间最大回撤只在**该段内部**重算峰值，与整段回测的最大回撤刻意不同；
- `tradeCount` 统计 `entryDate` 落在该段内的已平仓回合，各段之和等于总笔数（期末未平仓仓位不计入任何一段）；
- 段内夏普用段内日收益年化后减去无风险利率，样本不足时段内波动为 0、夏普记 0；
- 切粒度只切片、不重算：`lib/application/strategy/routes.js` 的 `reportPeriods` 读回已存 run 的权益曲线重新分组，`period` 不参与 `paramsHash`。

### 4.6 注册表 `registry.js`

```js
export function listStrategies()   // [{id,name,description,defaults,paramSchema}]
export function getStrategy(id)    // {id,name,defaults,validate,create}
```

- 已注册 `turtle`、`vsa`、`trend`、`meanrev`、`livermore`、`high52`、`vcp`；后续网格交易等按同一 `Strategy` 契约追加，门面无需改动。
- 每个注册项字段：`{id, name, description, defaults, normalizeParams, create, paramSpecs}`；`paramSpecs` 同时驱动 Web 参数表单与 `invest_strategy_detail`，因此新增可调项只需加一条 spec。
- 约束：`lib/domain/strategy/` 的纯计算模块相对 import 只能指向同目录的纯计算模块（`tests/architecture-layers.test.js` 断言），共享的指标与仓位逻辑必须放该目录内（如 `volatility.js`）。
- `validate(params)` 做范围与互斥校验（`entryPeriod > exitPeriod`、`maxUnits >= 1`、`allowShort` 必须 false 等），错误信息中文。
- 注册表不读配置；默认值来自 `config/strategy.json`，由实验层合并后传入。

---

## 5. 实验层设计（`lib/domain/strategy/backtest.js`）

### 5.1 输入

| 参数 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `ticker` | 是 | — | 裸代码，`normalizeTicker()` 识别市场 |
| `strategy` | 否 | `turtle` | 注册表 id |
| `startDate` | 是 | — | `YYYY-MM-DD` / `YYYYMMDD` |
| `endDate` | 是 | — | 同上，须晚于 start |
| `capital` | 否 | `1000000` | 初始资金（原币种） |
| `params` | 否 | `{}` | 策略参数深合并到配置默认值 |
| `refreshData` | 否 | false | 强制重拉 K 线 |
| `force` | 否 | false | 强制重算并覆盖同 hash 运行 |

### 5.2 生命周期接口（与现有领域一致）

```js
export async function query(config, { ticker, runId, limit }, options = {})
export async function build(config, req, options = {})       // 回测主流程
export async function forceBuild(config, req, options = {})  // build + force
```

流程：

1. 参数组装与校验（日期、资金 > 0、窗口 ≤ 20 年）。
2. `options.store ?? createStore(config)`（自有则 finally `closeStore`，沿用 `orchestrator.js` 模式）。
3. 解析策略 + 合并参数 + `validate`；得到 `warmupBars`。
4. 取数：窗口 `[startDate - 预热缓冲, endDate]`；缓存命中则读库，否则 `fetchKline` 后 `upsertKlines`。
5. 引擎回测（bars 全量参与指标计算，权益从 `startDate` 起算）。
6. 指标计算（策略 + 基准）。
7. `paramsHash` / `dataHash` → 查 `fin_backtest_run`：命中且 `data_hash` 一致 → `{reused:true}`；否则写入（`force` 覆盖）。
8. 返回结构化结果（不含 Markdown）。

### 5.3 输出结构

```json
{
  "runId": "bt_1f3c9a...",
  "reused": false,
  "ticker": "AAPL", "market": "US",
  "strategy": "turtle", "strategyName": "海龟交易法",
  "effectiveParams": { "...": "..." },
  "capital": 1000000,
  "startDate": "2015-01-01", "endDate": "2025-01-01",
  "dataRange": { "first": "2014-10-01", "last": "2024-12-31", "bars": 2516, "autype": "QFQ" },
  "metrics": { "...": "..." },
  "benchmark": { "...": "..." },
  "trades": [ { "...": "..." } ],
  "equity": [ { "date": "...", "equity": 0, "drawdownPct": 0 } ],
  "warnings": [],
  "configSource": { "strategy": "bundle|user", "params": "merged" }
}
```

- `equity` 全量返回给 Web/CLI；Markdown 只渲染摘要 + 最近 20 笔交易。

### 5.4 复用与可复现

- `paramsHash = sha256(canonicalJson({ticker, strategy, effectiveParams, capital, startDate, endDate, ktype, autype, costs, engineVersion}))`
- `runId = 'bt_' + paramsHash.slice(0, 16)`
- `dataHash = sha256(bars.map(b => `${b.date}|${b.open}|${b.high}|${b.low}|${b.close}|${b.volume}`).join('\n'))`
- `STRATEGY_ENGINE_VERSION = 1` 纳入 hash：规则变更自动让旧结果失效。
- 命中条件：`run_id` 存在 且 `params_hash` 一致 且 `data_hash` 与当前 bars 一致；`force` 跳过命中。
- 结果返回 `reused` 与 `dataRange`，用户能判断是否用了缓存。

### 5.5 预热窗口

- `warmupBars = max(entryPeriod, exitPeriod, atrPeriod) + 10` 根缓冲。
- 拉取起点：`startDate` 往前推 `warmupBars * 1.6` 个自然日；数据不足 → 显式 `insufficient_history`，提示后移 `startDate`，不静默用零值。
- 权益曲线只从 `startDate` 起；之前仅用于指标预热。

---

## 6. 门面层设计（`lib/application/strategy/` + `lib/interaction/`）

### 6.1 工具（`index.js` toolDefs）

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `invest_strategy_list` | 无 | 可用策略 + 参数表（默认值/范围/含义）+ 配置来源 |
| `invest_strategy_run` | `ticker, strategy?, startDate, endDate, capital?, params?, refreshData?, force?` | Markdown 报告 + `runId` + 指标摘要 |
| `invest_strategy_query` | `ticker?, runId?, limit?` | 运行列表或单次详情（Markdown 表格） |

- 与现有工具一致：`defineTool` + `Schema.object(...)` + `guardTool`；失败返回 `invest_strategy_run failed: ...`。
- 描述里写明「仅多头、日线、未计分红、不构成投资建议」。

### 6.2 CLI（`lib/interaction/api/cli.js`）

```
node lib/interaction/api/cli.js strategy-list
node lib/interaction/api/cli.js strategy-run --ticker AAPL --start 2015-01-01 --end 2025-01-01 \
     --capital 1000000 --params '{"entryPeriod":20,"exitPeriod":10}'
node lib/interaction/api/cli.js strategy-query --ticker AAPL --limit 10
node lib/interaction/api/cli.js strategy-query --run-id bt_1f3c9a...
```

- 加入 `commands` 表与 `--help` usage；输出单 JSON；退出码 0/1/2 沿用现有约定。

### 6.3 Web API（`lib/interaction/api/webApi.js`）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/invest/api/strategy/list` | 策略目录 + 默认参数 |
| GET | `/invest/api/strategy/run?ticker=&start=&end=&capital=&strategy=&period=&params=&force=` | 运行或复用一次回测（参数走 query string，见下） |
| GET | `/invest/api/strategy/runs?ticker=&limit=` 或 `?runId=` | 运行列表 / 单次结果详情 |
| GET | `/invest/api/strategy/periods?runId=&period=` | 对已存结果按季度/半年/年度重新切片 |

- 复用现有 `json()` / `options()` / 预检；参数错误 400，无数据 404，不吞异常。
- 页面只有 GET 通道（`webServer` 把请求转成 `Request(url, {method, headers})`，没有 body），所以 `params` 是 URL 编码后的 JSON 字符串，`force` 用 `1`。
- `period` 只影响报表切片，不进入 `paramsHash`：切换粒度不会产生新回测、也不重跑模拟，由 `lib/application/strategy/routes.js` 的 `reportPeriods` 读回该 run 的权益曲线重新分组。
- 交互入口在 `lib/interaction/view/ui/`：`interactiveStrategyMarkup.js`（tab 外壳 + 表单骨架）与 `interactiveStrategyClient.js`（`STRATEGY_SCRIPT`，拼进主脚本后共享 `api/esc/$/fmt`）。参数网格由 `/strategy/list` 的 `paramSpecs` 动态渲染，不在 markup 里硬编码任何策略旋钮。

### 6.4 渲染（`lib/interaction/view/backtestMarkdown.js`）

```js
export function renderReport(result)   // 单次报告
export function renderRunList(runs)    // 运行列表
```

报告结构：

```
## 海龟交易法回测 · AAPL（US）
区间 2015-01-01 ~ 2025-01-01 · 初始资金 1,000,000 USD · 2,516 根日线（QFQ）· 运行 bt_1f3c…

### 核心指标（策略 vs 买入持有）
| 指标 | 策略 | 基准 |
| 累计收益 / 年化收益 / 年化波动 / Sharpe / 最大回撤 / 胜率 / 盈亏比 / 交易次数 / 平均持仓 | … | … |

### 关键参数
入场 20 日 / 退出 10 日 / ATR 20 / 止损 2N / 每单位风险 1% / 最多 4 单位

### 最近交易（最多 20 笔）
| 方向 | 开仓日 | 开仓价 | 平仓日 | 平仓价 | 数量 | 盈亏 | 原因 |

### 风险提示
日线近似、次日开盘成交、未计分红、单标的多头、不构成投资建议。
```

- `renderReport` 纯函数，不读文件/不查库；数字格式统一（金额千分位、百分比两位小数）。

---

## 7. 配置设计

新增 `config/strategy.json`（bundle 只读默认），可被 `<workspace>/config/strategy.json` 覆盖，调用参数优先级最高：

```json
{
  "kline": {
    "ktype": "K_DAY",
    "autype": "QFQ",
    "maxCount": 1000,
    "pageDelayMs": 350,
    "maxAgeDays": 7,
    "timeoutMs": 180000
  },
  "backtest": {
    "defaultCapital": 1000000,
    "maxWindowYears": 20,
    "fillModel": "next_open",
    "commissionBps": 3,
    "minCommission": 0,
    "slippageBps": 2,
    "stampDutyBps": { "CN": 5, "HK": 0, "US": 0 },
    "riskFreeRatePct": 2,
    "tradingDaysPerYear": 252,
    "lotSize": { "US": 1, "HK": 100, "CN": 100 },
    "benchmark": "buy_and_hold"
  },
  "strategies": {
    "turtle": {
      "enabled": true,
      "params": {
        "entryPeriod": 20,
        "exitPeriod": 10,
        "atrPeriod": 20,
        "atrMethod": "wilder",
        "stopAtrMultiple": 2,
        "riskPerUnitPct": 1,
        "maxUnits": 4,
        "addOnAtrMultiple": 0.5,
        "stopMode": "last_entry",
        "entryTrigger": "close",
        "exitTrigger": "touch",
        "allowShort": false,
        "system2": { "enabled": false, "entryPeriod": 55, "exitPeriod": 20 }
      }
    }
  }
}
```

- `lib/infra/base/config.js`：`DEFAULTS.strategy` 增加同结构；`loadConfig()` 读取 `<workspace>/config/strategy.json` 优先于 bundle，写入 `configSource.strategy`。
- 合并顺序：`DEFAULTS.strategy` → bundle/user `config/strategy.json` → 工具 `params`；结果返回 `effectiveParams` 与 `configSource`。
- 禁止硬编码：佣金/滑点/限频/窗口/预热/手数全部来自配置（CLAUDE.md 5.2）。

---

## 8. 数据表设计（草案）

在 `lib/infra/db/schema.js` 的 `TABLES` 单一声明（同时生成 sqlite/mysql DDL）。

### 8.1 `fin_kline`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `ticker` | code | 裸代码 |
| `market` | market | US/HK/CN |
| `ktype` | text | `K_DAY` |
| `autype` | text | `QFQ` / `NONE` |
| `time_key` | text | `YYYY-MM-DD HH:MM:SS` |
| `trade_date` | text | `YYYY-MM-DD`（窗口查询用） |
| `open/high/low/close` | real | 原始价格 |
| `volume` | real | 成交量 |
| `turnover` | real | 成交额（可空） |
| `change_rate` | real | 涨跌幅（可空） |
| `last_close` | real | 前收（可空） |
| `source` | source | `futu` |
| `updated_at` | ts | 采集时间 |

唯一键 `(ticker, ktype, autype, time_key)`；索引 `(ticker, trade_date)`。

### 8.2 `fin_backtest_run`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `run_id` | text（唯一） | `bt_` + paramsHash 前 16 位 |
| `ticker` / `market` | code / market | 标的 |
| `strategy` | text | `turtle` |
| `ktype` / `autype` | text | 数据口径 |
| `start_date` / `end_date` | text | 回测区间 |
| `capital` | real | 初始资金 |
| `params_json` | text | 生效参数 |
| `params_hash` | text | 参数指纹 |
| `data_hash` | text | 实际 bars 指纹 |
| `engine_version` | int | 规则版本 |
| `status` | status | `ok` / `error` |
| `metrics_json` / `equity_json` / `trades_json` / `warnings_json` | text | 结果 |
| `created_at` | ts | 运行时间 |

索引 `(ticker, created_at)`；`run_id` 唯一；MySQL 用 `LONGTEXT`（沿用 schema 的 `text` 映射）。

---

## 9. 测试计划

| 测试文件 | 覆盖点 |
| --- | --- |
| `tests/strategy-indicators.test.js` | TR/ATR（Wilder 与 SMA）、Donchian 不含当根、预热 null、长度对齐 |
| `tests/strategy-turtle.test.js` | 突破入场、10 日退出、2N 止损、0.5N 加仓、最大单位、两种 `stopMode`、参数校验 |
| `tests/strategy-simulator.test.js` | 次日开盘成交（无未来函数）、跳空止损价、整手取整、现金不足、费用/滑点、权益恒等式 |
| `tests/strategy-metrics.test.js` | 累计/年化/波动/Sharpe/最大回撤/胜率/盈亏比/暴露度，小样本手算断言 |
| `tests/strategy-store.test.js` | 建表幂等、upsert 冲突更新、时间窗查询、run 读写与唯一键 |
| `tests/strategy-backtest.test.js` | 实验层：fake kline provider + 内存 store；复用/改参/改数据/force 四种路径 |
| `tests/kline.test.js` | 子进程参数拼装、stdout JSON 解析、错误码映射（stub `runFutuScript`） |
| `tests/strategy-livermore.test.js` | 关键点几何（不含当根）、收盘强势/量能确认、`confirmBars` 分根确认、10% 规则返回 null、持续/反转两类关键点、试探金字塔规模、两种 `stopMode`、撮合端 2N 止损与多单位平仓 |
| `tests/strategy-high52.test.js` | 52 周新高不含当根、动量/放量两个可选过滤、均线与吊灯止损两种离场、不加仓 |
| `tests/strategy-vcp.test.js` | 参数校验与注册、摆动点 `confirmedAt`（确认前不可见）、收缩配对与深度、逐次收窄才入场、收缩加深不入场、无放量不入场、均线与基底低点离场、撮合无加仓 |
| `tests/strategy-facade.test.js` | 工具参数校验、CLI 分发、Web 路由 200/400、Markdown 渲染结构 |
| `tests/python/test_fetch_kline_py.py` | 参数校验、分页合并、bar 归一化（纯函数，不 import futu） |

- 修改 `tests/architecture-layers.test.js`：顶层目录白名单收紧为 `application/domain/infra/interaction`；新增 `DOMAIN_SERVICES.strategy` 断言（`lib/domain/strategy/backtest.js` 导出 query/build/forceBuild）；新增 `lib/domain/strategy/` 纯模块白名单断言。仅新增约束，不削弱现有断言。
- 全部用例 `node --test`；不引入 mock 库，用 stub 对象/临时 home + sqlite。
- 真实 OpenD 端到端不作为 CI 用例，P5 手工验证。

---

## 10. 执行计划

| 阶段 | 内容 | 主要文件 | 验收标准 |
| --- | --- | --- | --- |
| P0 配置与存储 | `config/strategy.json`、`DEFAULTS.strategy`、两张表、store 方法（sqlite+mysql） | `config/strategy.json`、`lib/infra/base/config.js`、`lib/infra/db/{schema,sqlite,mysql,store}.js` | 建表幂等；两方言字段一致；`strategy-store.test.js` 绿 |
| P1 行情基建 | K 线侧车 + 适配器 + 单测 | `scripts/fetch_kline_json.py`、`lib/infra/futu/kline.js`、`tests/strategy-kline.test.js`、`tests/python/test_fetch_kline_json.py` | 无 OpenD 时中文报错且 exit 2；有 OpenD 时分页拉满窗口；解析/错误映射用例绿 |
| P2 策略引擎 | 指标、海龟规则、撮合、绩效、注册表、单测 | `lib/domain/strategy/*.js`、`tests/strategy-engine.test.js` | 突破/退出/止损/加仓/整手/无未来函数用例绿；纯函数无 IO |
| P3 实验层 | 生命周期、取数编排、复用语义、单测 | `lib/domain/strategy/backtest.js`、`tests/strategy-experiment.test.js` | 同参复用同一 runId；改参/改数据重算；force 覆盖 |
| P4 门面层 | 4 工具、4 CLI、3 路由、Markdown、架构测试、文档 | `index.js`、`lib/application/strategy/**`、`lib/interaction/**`、`README.md`、`SKILL.md` | 工具可调用；CLI 输出单 JSON；路由 200/400；架构测试绿 |
| P5 验收 | 真实标的端到端 + 包体检查 + 版本号 | 无新增代码（`package.json` 0.9.0） | 1 美股 + 1 港股各跑 10 年，人工核对 3 笔交易与指标；`npm pack --dry-run` 含 `scripts/`、`config/`、`lib/` |

实施状态（2026-12-04）：P0–P4 完成，相关测试全绿（store 4、kline 4、engine 12、experiment 5、facade 4、db-schema 9、architecture 7、python 12）；`npm pack --dry-run` 已含新文件且排除 `__pycache__`（151 files，0.9.0）。P5 的包体检查与版本号已完成；真实行情冒烟未能在本机会话内执行——沙箱禁止 Node 以管道方式拉起 Python（`spawn EPERM`），且可信解释器（Anaconda 3.14 自带 futu）运行时 OpenD 客户端需写 `%APPDATA%\\com.futunn.FutuOpenD\\Log`，被 workspace-write 拒绝。需在非沙箱会话或用户本机执行：`node lib/interaction/api/cli.js strategy-run --ticker AAPL --start 2015-01-01 --end 2024-12-31`。
实施状态补充（VSA，2026-12-04）：`lib/domain/strategy/vsa.js` + 注册表/配置/文档/测试已落地，`tests/strategy-vsa.test.js` 13 用例绿、注册表 27 个可调参数。该策略替换了此前的威科夫区间状态机实现：威科夫版本在真实日线上暴露了两个结构性问题——滚动支撑永不触发、滚动阻力导致入场次日翻转——修补后仍只有 5 年 4–5 笔交易。VSA 改为逐根相对度量（价差/收盘位置/量比）后，规则不再依赖会在持仓期间漂移的锚点。

真实数据校准（2021-01-01 至 2026-06-30，OpenD 前复权日线，AAPL 1378 根 / 00700 1347 根）：首版 VSA 在 AAPL 上**零成交**，漏斗探针显示 1378 根里“同时回测前低 + 窄幅 + 缩量”出现 0 次——把两个独立的 VSA 概念错误地合并成了一个条件。修正一：新增 `requireSupportTouch`（默认 false），No Supply 判据本身不要求触碰前低。修正后策略开始成交，但每笔只持有 1–2 周；逐根归因显示离场由 upthrust 规则触发，而该规则当时**没有量能条件**（只要突破前高且收盘偏弱即成立，AAPL 有 66 根这样的 bar）。修正二：新增 `upthrustVolumeRatio`（默认 1.5），上冲回落必须伴随放量才认定为供给出现。修正后 AAPL 3 笔（+4.11%，暴露 5.37%）、00700 7 笔（+0.48%，暴露 2.97%）；入场与离场各做了 8 组参数扫描，无一组在 3–7 笔样本上给出稳健改善，故默认参数保持不变。

实施状态补充（趋势跟踪 / 均值回归 / 波动率目标化，2026-12-05）：新增 `lib/domain/strategy/trend.js`（`mode`：dual_ma / tsmom / both）、`lib/domain/strategy/meanrev.js`（`mode`：bollinger / rsi2 / either，含 `requireUptrend` 趋势过滤与 `maxHoldBars` 时间止损）、`lib/domain/strategy/volatility.js`（`annualizedVolPct` / `volTargetShares`）；turtle 与 vsa 各新增 `volTargetPct`（默认 0 = 关闭）与 turtle 的 `maxPositionPct`。注册表扩到 4 个策略，`tests/strategy-trend-meanrev.test.js` 11 用例绿，`strategy-engine` 17、`strategy-vsa` 13、`strategy-experiment` 5、`strategy-facade` 4、`strategy-tab-ui` 7、`strategy-periods` 7、`architecture-layers` 7 全绿。

实测（同窗口 2021-01-01..2026-06-30，默认参数）：AAPL 上 turtle +102.39%（回撤 8.84%、夏普 1.02、20 笔）、trend/dual_ma −3.08%（10 笔）、trend/tsmom +7.08%（18 笔）、meanrev/bollinger +0.95%（15 笔）、meanrev/rsi2 −8.55%（41 笔）、买入持有 +130.12%；00700 上 turtle +9.02%（23 笔）、trend/dual_ma +5.93%（4 笔）、trend/tsmom −3.29%、meanrev/bollinger +3.28%（11 笔）、meanrev/rsi2 +3.86%（30 笔）、买入持有 −15.59%。四条新路径在两标的上均未跑赢各自的 turtle 基线且夏普多为负——属单一标的、单一窗口的样本噪声（趋势跟踪在 2022 年震荡市被反复止损；均值回归在单边新高里吃不到主升段），不能据此判定策略优劣，需换标的与窗口再验。因此四项默认参数均保持教科书口径，未对样本做拟合。

实施状态补充（利弗莫尔关键点，2026-12-07）：新增 `lib/domain/strategy/livermore.js`（35 个可调参数，设计稿见 [livermore-strategy-design.md](./livermore-strategy-design.md)），`indicators.js` 新增 `priorRange`（前 N 根箱体 `{upper, lower, width, count}`，`count` 供 `consolidationMinBars` 判整固根数）；注册表扩到 5 个策略，`lib/infra/base/config.js` 与 `config/strategy.json` 同步 `livermore` 段。三处硬编码策略清单（`strategy-engine`、`strategy-trend-meanrev`、`strategy-vsa`）与架构测试的纯模块白名单已补 `livermore`。`tests/strategy-livermore.test.js` 15 用例绿；`strategy-*.test.js` + `web-api` + `architecture-layers` 共 103 用例（102 通过、1 跳过）。取向：`stopMode` 最终为 `last_entry` / `first_entry` 两档（原设计的 `per_unit` 在撮合层单一 `stopPrice` 的约束下无法表达），默认 `last_entry` 与海龟同语义。

- 步数预估 35~45 个工具步；按 AGENTS.md 在 30/50 步节点主动汇报。

实施状态补充（海龟量能确认，2026-12-04）：`lib/domain/strategy/turtle.js` 新增 `volumeConfirm` / `volumePeriod` / `volumeMultiple`（默认 true / 20 / 1），`lib/domain/strategy/indicators.js` 新增 `priorSma`（前 N 根均值，不含当根）。五处默认值（`TURTLE_DEFAULTS`、`normalizeTurtleParams`、`registry.js` 的 `TURTLE_PARAM_SPECS`、`lib/infra/base/config.js`、`config/strategy.json`）已对齐。测试：`tests/strategy-engine.test.js` 14 → 17（新增量能放行 / 量能拒绝 + 缺量能做空判 / 基准不含当根 / 预热延后各一条），全部绿灯；`strategy-experiment` 的 fixture 补了放量 bar（原为全平量，新规则下永不触发）。

实测取舍（2021-01-01..2026-06-30，OpenD 前复权日线，同一份数据、同一成本口径）：

| 标的 | 口径 | 收益 | 笔数 | 胜率 | 回撤 | 夏普 | 暴露 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| AAPL | 无量能 | +107.92% | 22 | 55% | 8.76% | 1.04 | 39.0% |
| AAPL | **1.0×（默认）** | **+102.39%** | 20 | 55% | 8.84% | 1.02 | 37.2% |
| AAPL | 1.2× | +85.21% | 15 | 53% | 9.36% | 0.94 | 29.5% |
| AAPL | 1.5× | +33.78% | 12 | 42% | 10.74% | 0.43 | 16.4% |
| AAPL | 2.0× | +16.31% | 7 | 29% | 12.10% | 0.14 | 10.9% |
| 00700 | 无量能 | +16.14% | 24 | 25% | 13.43% | 0.13 | 19.7% |
| 00700 | **1.0×（默认）** | **+9.02%** | 23 | 26% | 13.86% | 0.00 | 18.8% |
| 00700 | 1.5× | +10.20% | 17 | 29% | 16.22% | 0.01 | 14.3% |

结论：AAPL 上量能确认随阈值提高**单调降低收益**（+107.92% → +102.39% → +85.21% → +33.78% → +16.31%），回撤反而略增，换来的是暴露度下降（39.0% → 37.2% → 29.5% → 16.4% → 10.9%）。00700 上并非单调（1.0× 9.02% < 1.2× 9.55% < 1.5× 10.20%），说明该标的样本内噪声大于阈值效应，不宜据单点结论调参。综合来看 1.0× 是“几乎不损收益 + 保留缩量过滤”的稳健选择，故设为默认；追求更强过滤需接受收益显著下降。突破漏斗（AAPL 136 次原始突破）：≥1.0× 78 次、≥1.2× 43 次、≥1.5× 19 次、≥2.0× 9 次——1.0× 已滤掉 43%，1.5× 滤掉 86%。

---

## 11. 风险与待确认决策

### 11.1 已知风险

| 风险 | 影响 | 应对 |
| --- | --- | --- |
| OpenD 连接不稳定/限频 | 拉取失败或变慢 | 分页 sleep 350ms；失败显式中文化；`refreshData` 重试 |
| QFQ 复权因子随除权变化 | 缓存历史与最新口径不一致 | `maxAgeDays=7` 过期重取 + `data_hash` 追踪 + `force` 刷新 |
| 日线近似（盘中路径未知、涨跌停/停牌） | 成交价与真实有偏差 | 报告明确「近似回测」；次日开盘 + 滑点；缺 bar 跳过并记 warnings |
| 未计分红再投资 | 高股息标的收益被低估 | 报告风险提示；Phase 2 接企业行动做分红调整 |
| 港股每手股数 / A 股 T+1 | 仓位与可卖约束偏差 | 手数可配；日线次日成交天然满足 T+1 卖出；不建模融资 |
| 单标的多头 | 无法评估组合风险 | 明确范围；后续扩展多标的与做空 |
| 架构测试扩展 | 五个顶层目录偏离原四层约定 | 子层 rank + 白名单 + 生命周期断言补齐约束；文档记录决策 |

### 11.2 已确认决策

见文首「确认记录」表。无剩余待确认项。
