# Livermore 关键点交易策略设计方案

- 版本：v0.2（已落地）
- 日期：2026-12-07
- 目标仓库：`dsh-invest-assistant`
- 依据：《买在关键点》（杰西 · 利弗莫尔 / Jesse Livermore，Pivotal Points 交易体系）
- 状态：已按第 10 节清单落地——`lib/domain/strategy/livermore.js`（35 个可调参数）、`indicators.js` 的 `priorRange`、注册表与 `config/strategy/strategy.json` 的 `livermore` 段、`tests/strategy-livermore.test.js`（15 用例）。落地时两处与 v0.1 不同：`stopMode` 枚举改为 `last_entry` / `first_entry`（`per_unit` 在撮合层单一 `stopPrice` 下无法表达）；`priorRange` 额外返回 `count`（窗口内有效 bar 数）供 `consolidationMinBars` 使用。

---

## 1. 目标

把《买在关键点》的交易框架翻译成**该仓库现有策略引擎可直接承载**的规则集：

1. 沿用现有四层结构与环境：规则集落在 `lib/domain/strategy/livermore.js`（L3 纯函数规则），由 `simulator.js` 撮合，经 `registry.js` 注册，参数由 `config/strategy/strategy.json` 的 `strategies.livermore` 驱动。
2. **所有指标与进出场时机可配置**：不进代码、不硬编码，全部走三层配置覆盖（bundle `config/strategy/strategy.json` → `<workspace>/config/strategy/strategy.json` → 调用参数 `params`）。
3. 与现有 `turtle` / `vsa` / `trend` / `meanrev` 保持同一契约（`prepare / entrySignal / exitSignal / addLevel / stopLevel / sizeUnit`），使回测、复用、报告、Web/CLI/工具能力零改动即可用。

**非目标**：不接实盘；不做多标的组合与资金分配；不做参数寻优；不做分钟级行情；不新增运行时依赖。

---

## 2. 原著框架 → 可量化条款

利弗莫尔体系不是指标系统，而是**「等待关键点 → 小仓试探 → 确认后加码 → 快速止损」** 的流程。下表把原著的表述逐条落到可实现条款，并标明由哪个参数控制：

| # | 原著原则 | 可量化条款 | 控制参数 |
| --- | --- | --- | --- |
| 1 | 只在「关键点」（Pivotal Point）买卖，不到关键点不入场 | 关键点 = 前 `swingLookback` 根的最高价 `U[i]` / 最低价 `L[i]`（**不含当根**）；入场必须**穿越**关键点，且穿越幅度 ≥ `breakoutAtrMultiple × N` | `swingLookback` / `breakoutAtrMultiple` |
| 2 | 关键点分两类：**反转关键点**与**持续关键点** | `entries` 三选一：`continuation` / `reversal` / `either`，两类各有独立判定（5.1 / 5.2） | `entries` / `requireConsolidation` |
| 3 | 突破必须「有量」配合，无量突破是陷阱 | `volume[i] ≥ volumeMultiple × 前 volumePeriod 根均量`（基准**不含当根**，与 `turtle` 的量比口径一致） | `volumeConfirm` / `volumePeriod` / `volumeMultiple` |
| 4 | 突破必须「收在强势位置」，长上影线的突破不算 | `(close − low) / (high − low) ≥ closeUpperFraction` | `closeUpperFraction` |
| 5 | 「时间要素」：给市场时间确认，不抢跑 | 突破后需连续 `confirmBars` 根收盘价站在关键点之上（默认 1 = 当根确认） | `confirmBars` |
| 6 | 先小仓试探，方向对了再加码（金字塔） | 首仓 = 满仓规模 × `probeFraction`；每上涨 `addOnAtrMultiple × N` 加 1 单位，规模按 `addScale` 逐级递减，最多 `maxUnits` 单位 | `probeFraction` / `addOnAtrMultiple` / `addScale` / `maxUnits` |
| 7 | 绝不摊平亏损，只在盈利仓位上加码 | 加码价必须**高于**上一单位成交价（`lastEntryPrice + addOnAtrMultiple × N`），跌破即止损，不存在向下补仓路径 | `addOnAtrMultiple` |
| 8 | 单笔亏损不超过本金的 10% | 若 `stopAtrMultiple × N / price > maxLossPct/100`，**放弃该笔交易**（不是放宽止损） | `maxLossPct` / `stopAtrMultiple` |
| 9 | 趋势破坏立即离场，不跟市场争论 | 收盘跌破上升结构的最近低点 `priorLow(exitBreakLookback)` 或跌破趋势均线 → 清仓 | `exitOnKeyPointBreak` / `exitBreakLookback` / `exitOnTrendBreak` |
| 10 | 保护浮盈，让利润奔跑但守住回撤 | 自入场后最高收盘回撤 `trailingAtrMultiple × N` → 离场 | `trailingAtrMultiple` |
| 11 | 买了不涨就是错（时间成本） | 持有 `maxHoldBars` 根后，期间最大浮盈仍 < `timeStopMinGainAtr × N` → 离场 | `maxHoldBars` / `timeStopMinGainAtr` |
| 12 | 不在市场过热时持有 | 收盘价高出趋势均线 `extensionAtrMultiple × N` → 离场（默认关闭） | `extensionAtrMultiple` |
| 13 | 只做「活跃龙头」，不碰冷门股 | 属于**标的选择**，不在规则层判定：`lib/infra/futu/kline.js` 已为每根 bar 落 `turnover`，若需流动性门槛应由基建层预筛（本设计不含，见第 11 节风险） | —（不设参数） |

> 说明：原著第 13 条属于标的选择，不属于规则集，故不在 `params` 中；文档在此显式声明以免被误认为遗漏。同理，第 1 条的「整数关口」这一原著细项未建模（见第 11 节风险），当前用 N 日极值近似关键点。

---

## 3. 指标设计（全部可配置）

规则集只消费**与输入 bars 等长的数组**，预热期填 `null`（与 `indicators.js` 现有约定一致），任何指标都不得读取未来数据。

### 3.1 指标清单

| 指标 | 定义 | 现有实现 | 需新增 |
| --- | --- | --- | --- |
| `N[i]`（ATR） | Wilder 平滑的真实波幅 | `indicators.js` `atr(bars, atrPeriod, atrMethod)` | 否 |
| `trend[i]` | `SMA(close, trendPeriod)` | `indicators.js` `sma` | 否 |
| `trendSlope[i]` | `trend[i] − trend[i − trendSlopeBars]` | 组合实现 | 否（一行） |
| `U[i]`（上方关键点） | `max(high[i−swingLookback .. i−1])` | `indicators.js` `priorHigh` | 否 |
| `L[i]`（下方关键点） | `min(low[i−swingLookback .. i−1])` | `indicators.js` `priorLow` | 否 |
| `volBase[i]`（量能基准） | `mean(volume[i−volumePeriod .. i−1])` | `indicators.js` `priorSma` | 否 |
| `volRatio[i]` | `volume[i] / volBase[i]` | 组合实现 | 否（一行） |
| `boxHeight[i]`（整固箱体高度） | `(max(high) − min(low))` over `[i−consolidationLookback, i−1]`，再除以 `N[i]` 得相对高度 | 组合 `priorExtreme` | 是：新增 `indicators.js` `priorRange(bars, period)` 返回 `{upper, lower, width, count}`（`count` = 窗口内有效 bar 数，供 `consolidationMinBars` 判整固根数；一次扫描避免重复三次） |
| `closePos[i]` | `(close − low) / (high − low)`（价差为 0 时取 0.5，与 `vsa.js` `barMetrics` 同口径） | 组合实现 | 否 |

### 3.2 设计取舍

- **关键点不含当根**：`U[i]`/`L[i]` 取 `i` 之前的历史，当根只负责「是否穿越」。若把当根计入，突破当根的 high 会把关键点顶高，穿越条件永远不成立——这是 `turtle` 通道口径的直接复用。
- **量能基准不含当根**：放量会把均值抬高、量比自我稀释；与 `turtle.entrySignal` 的量比口径保持一致，避免同一份数据上两套语义。
- **不用滚动「区间状态机」**：威科夫版 VSA 的失败教训（见 `docs/trading-strategy-design.md` 4.3b 设计取舍）是锚点会在持仓期间漂移。本设计里所有关键点都在**入场当根**被冻结进 `state`（`state.entryKeyPoint`），持仓期间的离场判定只用冻结的锚点与当前 bar，不会出现「入场次日即被新刷新的关键点击穿」。

---

## 4. 参数总表（默认值即 `config/strategy/strategy.json` 内容）

### 4.1 趋势与结构

| 参数 | 类型 | 范围 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `trendPeriod` | int | 2–500 | 150 | 主要趋势均线周期（利弗莫尔看「主要趋势」，远长于一般策略的 50/200） |
| `trendSlopeBars` | int | 1–120 | 20 | 判定趋势方向的斜率回看根数 |
| `swingLookback` | int | 5–250 | 20 | 关键点（前高/前低）回看周期，**不含当根** |
| `consolidationLookback` | int | 5–250 | 20 | 整固箱体回看周期 |
| `consolidationMinBars` | int | 1–250 | 10 | 箱体最少根数；不足视为「没有整固」 |
| `atrPeriod` | int | 2–250 | 20 | N 值周期 |
| `atrMethod` | enum | `wilder` / `sma` | `wilder` | ATR 算法 |

### 4.2 入场（关键点判定）

| 参数 | 类型 | 范围 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `entries` | enum | `continuation` / `reversal` / `either` | `continuation` | 交易哪一类关键点 |
| `entryTrigger` | enum | `close` / `touch` | `close` | `close`：收盘穿越（次日开盘成交）；`touch`：盘中触及关键点即挂单 |
| `breakoutAtrMultiple` | number | 0–5 | 0.25 | 穿越幅度下限，单位 N；防「擦边突破」 |
| `closeUpperFraction` | number | 0.5–1 | 0.6 | 收盘强度线：`closePos ≥` 该值 |
| `volumeConfirm` | bool | — | true | 是否要求放量突破 |
| `volumePeriod` | int | 2–250 | 20 | 量能基准周期 |
| `volumeMultiple` | number | 0.1–10 | 1.5 | 量比下限（1.5 = 较前 20 日均量放大 50%） |
| `confirmBars` | int | 1–10 | 1 | 突破后需连续 N 根收盘站稳关键点（1 = 当根即确认） |
| `requireConsolidation` | bool | — | true | 持续关键点是否要求突破前存在窄幅整固 |
| `consolidationMaxAtrMultiple` | number | 0.5–20 | 3 | 整固箱体相对高度上限（箱高 / N） |
| `reversalLookback` | int | 5–250 | 30 | 反转关键点：下跌结构中「反弹高点」的回看周期 |

### 4.3 仓位与风险

| 参数 | 类型 | 范围 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `riskPerUnitPct` | number | 0.01–25 | 1 | 每单位风险占权益 %（止损距离为 `stopAtrMultiple × N`） |
| `maxPositionPct` | number | 1–100 | 100 | 单标的最大仓位占权益 %（`volTargetPct > 0` 时作杠杆上限） |
| `maxUnits` | int | 1–20 | 4 | 最大单位数（含首仓） |
| `probeFraction` | number | 0.1–1 | 0.5 | 首仓占「满仓规模」的比例（试探仓） |
| `addOnAtrMultiple` | number | 0.1–10 | 1 | 加码间距，单位 N（逐级抬高的成交价） |
| `addScale` | number | 0.1–1 | 0.6 | 第 k 次加码规模 = 满仓规模 × `addScale^k`（k 从 1 起，金字塔递减） |
| `stopAtrMultiple` | number | 0.1–20 | 2 | 每单位止损距离 = 2N |
| `maxLossPct` | number | 0–50 | 10 | 利弗莫尔 10% 规则：止损距离超过该比例则**放弃入场**；0 = 关闭 |
| `stopMode` | enum | `last_entry` / `first_entry` | `last_entry` | 全仓止损锚定最近加仓价，或锚定首仓价不再上移（原设计的 `per_unit` 在撮合层单一 `stopPrice` 下无法表达，已改为 `first_entry`） |
| `volTargetPct` | number | 0–100 | 0 | 波动率目标（年化 %），>0 时替代 ATR 风险预算，见 `volatility.js` |

### 4.4 出场

| 参数 | 类型 | 范围 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `exitOnKeyPointBreak` | bool | — | true | 收盘跌破「冻结的上升结构低点」即离场 |
| `exitBreakLookback` | int | 3–250 | 10 | 反向关键点回看周期（用于入场时冻结 `state.exitKeyPoint`） |
| `exitOnTrendBreak` | bool | — | false | 收盘跌破 `trend` 均线即离场（与 `exitOnKeyPointBreak` 二选一或并用） |
| `trailingAtrMultiple` | number | 0–20 | 3 | 移动止损：自最高收盘回撤 N 倍 ATR；0 = 关闭 |
| `maxHoldBars` | int | 0–250 | 0 | 时间止损根数；0 = 关闭 |
| `timeStopMinGainAtr` | number | 0–20 | 1 | 时间止损要求的「最小浮盈」（N 的倍数） |
| `extensionAtrMultiple` | number | 0–20 | 0 | 过热离场：`close − trend ≥` N 倍 ATR；0 = 关闭（默认关闭） |

> 全部参数进入 `registry.js` 的 `LIVERMORE_PARAM_SPECS`（`{key,label,type,min,max,default}`），使 `invest_strategy_detail`、CLI `strategy-detail`、Markdown 报告参数表自动获得说明；`normalizeLivermoreParams` 负责校验与填充默认值（超范围/未知枚举直接抛错，与 `turtle` 同风格）。

---

## 5. 规则精确定义

约定：`i` 为评估当根；**成交在 `i+1` 开盘**（`fillModel = next_open`）；`N = N[i]`；所有 `U/L/trend/volBase` 均取 `i` 当根的值（历史窗口，不含未来）。

### 5.1 入场 · 持续关键点（`entries` 含 `continuation`）

按顺序全部满足：

1. **趋势成立**：`close[i] > trend[i]` 且 `trendSlope[i] > 0`。
2. **整固存在**（`requireConsolidation = true` 时）：在 `[i − consolidationLookback, i − 1]` 上，
   `(max(high) − min(low)) / N[i] ≤ consolidationMaxAtrMultiple`，且该窗口内有效 bar 数 ≥ `consolidationMinBars`。
   语义：利弗莫尔反复强调「关键点之前的窄幅整固」——没有蓄势的突破是噪声。
3. **穿越关键点**：`entryTrigger = close` 时 `close[i] > U[i] + breakoutAtrMultiple × N`；`touch` 时 `high[i] > U[i] + breakoutAtrMultiple × N`。
4. **量能**（`volumeConfirm = true` 时）：`volRatio[i] ≥ volumeMultiple`；`volBase[i]` 为 `null` 或 `volume` 非有限数 → **不放行**（缺数据不等于满足条件）。
5. **收盘强度**：`closePos[i] ≥ closeUpperFraction`。
6. **时间确认**（`confirmBars > 1` 时）：当根只记录 `state.armed = { level: U[i], barsAbove: 1 }` 并返回 `null`；其后每根若 `close > level` 则 `barsAbove += 1`，达到 `confirmBars` 才返回信号，否则重置 `armed = null`。

返回：

```js
{ level: U[i], mode: 'continuation' }
```

### 5.2 入场 · 反转关键点（`entries` 含 `reversal`）

按顺序全部满足：

1. **下跌结构成立**：`close[i] < trend[i]` 且 `trendSlope[i] < 0`（用主趋势均线定义「跌势」，而不是自定义波段计数——可配置、可解释）。
2. **突破反弹高点**：令 `R[i] = priorHigh(bars, reversalLookback)`（跌势中的最后一个反弹高点），
   `close[i] > R[i] + breakoutAtrMultiple × N`（`touch` 时用 `high`）。
3. **量能**、**收盘强度**、**时间确认** 三项与 5.1 的第 4/5/6 条完全相同（参数复用，不另设一套）。

返回：

```js
{ level: R[i], mode: 'reversal' }
```

> `entries = either` 时两类独立判定，先持续后反转（同一根两者都成立时持续优先，因为它的结构更强）。

### 5.3 建仓时的状态冻结

收到入场信号的那一根 bar，规则集立即冻结三个锚点，之后持仓期间不再刷新：

```js
state.entryKeyPoint = level                 // 入场穿越的关键点
state.exitKeyPoint  = L[i]                  // 上升结构的最近低点（priorLow(exitBreakLookback)）
state.signalLow     = bars[i].low           // 信号根低点
state.highestClose  = bars[i].close
state.barsHeld      = 0
state.units         = 0
state.firstEntryPrice = null                // 首仓成交价，由 stopLevel 第一次调用时写入
```

语义：**离场只认入场时看到的关键点**，避免「滚动支撑被刷新」导致的次日翻转（VSA 版修复过的同类缺陷）。

### 5.4 止损（每单位）

- 单位止损价：`entryPrice − stopAtrMultiple × N`（`stopMode = last_entry` 时全仓锚定最近一次成交价，与 `turtle` 同语义）；
- **入场前校验（利弗莫尔 10% 规则）**：在 `entrySignal` 的最后一关判定 `stopAtrMultiple × N[i] / close[i] > maxLossPct / 100` → **返回 `null`（不产生信号）**。此时成交价（次日开盘）尚不可知，故以信号当根收盘价作参考价；宁可错杀不可放宽止损。
  - 注意契约限制：`simulator` 不会为「无信号」写 `warnings`（只对「有信号但买不起」写）。因此审计口径是**该根没有产生成交**，而不是一条 warning；落地时若要可观测，可在结果统计中对比「关键点被穿越但未成交」的根数（后处理，不改撮合层）。
- 止损由 `simulator.js` 以「盘中触及」撮合：`open[i+1] ≤ stop` 时按开盘价成交（跳空更差），否则按止损价 + 滑点。

### 5.5 加码（金字塔）

持多仓、`units < maxUnits` 时，`addLevel(lastEntryPrice, N) = lastEntryPrice + addOnAtrMultiple × N`；`high[i] ≥ addLevel` 即加 1 单位。

- 规模下标：`k = 0` 为首仓（规模 = 满仓规模 × `probeFraction`），`k ≥ 1` 为第 k 次加码（规模 = 满仓规模 × `addScale^k`），规模严格递减；
- 加码**永不向下**：price 必须高于上一单位成交价，规则天然排除摊平；
- 加码不量能确认（与 `turtle` 一致：加码是已有趋势的确认，不是新突破）；
- **实现要点**：`simulator` 不给规则集传 `units`，但成交后必调 `stopLevel(price, atr)` 一次（`simulator.js` 的 `buy()` 末尾），因此规则集在闭包里计数：`stopLevel` 里 `state.firstEntryPrice ??= price; state.units += 1`；`entrySignal` 返回信号时重置 `state.units = 0`、`state.firstEntryPrice = null`。`sizeUnit` 在此之前调用，读到的 `state.units` 正好是 `k`。

### 5.6 出场（优先级从上到下）

1. **止损**：由撮合层执行（5.4），优先级最高。
2. **反向关键点破坏**（`exitOnKeyPointBreak`）：`close[i] < state.exitKeyPoint` → 清仓。
   语义：利弗莫尔「趋势破坏即离场」——上升结构里最后一个低点被收盘击穿，等于关键点失守。
3. **趋势破坏**（`exitOnTrendBreak`）：`close[i] < trend[i]` → 清仓。
4. **移动止损**（`trailingAtrMultiple > 0`）：`close[i] < state.highestClose − trailingAtrMultiple × N` → 清仓。
5. **时间止损**（`maxHoldBars > 0`）：`state.barsHeld ≥ maxHoldBars` 且 `(state.highestClose − state.firstEntryPrice) < timeStopMinGainAtr × N` → 清仓。语义：「买了不涨就是错」——以首仓成本衡量，不受后续加码摊高成本的影响。
6. **过热离场**（`extensionAtrMultiple > 0`）：`close[i] − trend[i] ≥ extensionAtrMultiple × N` → 清仓。

> 出场一律全仓一次清空（`simulator` 的 `sell` 语义），不做分批减仓：本策略的核心是「关键点失守 = 判断错了」，不是风险平价。

### 5.7 仓位规模

```
perShareRisk = stopAtrMultiple × N            （volTargetPct = 0 时）
fullSize      = min( floor(equity × riskPerUnitPct/100 ÷ perShareRisk),
                     floor(equity × maxPositionPct/100 ÷ price),
                     floor(cash ÷ price) )
unitSize(k)   = floor( fullSize × (k === 0 ? probeFraction : addScale ** k) ÷ lotSize ) × lotSize
```

- `volTargetPct > 0` 时改用 `volatility.js` 的 `volTargetShares`，此时 `maxPositionPct` 充当杠杆上限（与 `turtle` / `vsa` 一致）；
- 不足 1 手 → 跳过并写 `warnings`（与现有策略同文案风格）。

### 5.8 同一根 bar 的处理顺序

`simulator.js` 已固定：**挂单成交 → 止损 → 加码 → 收盘信号**。本策略不改变该顺序，只在文档中声明依赖：

- 入场信号在 `i` 收盘产生，`i+1` 开盘成交；
- 若 `i+1` 开盘即触发止损（跳空），先止损再考虑加码——不会出现「跳空低开还加仓」；
- 加码与出场信号同根出现时，出场优先（下一根开盘执行清仓，加码单被丢弃）。

### 5.9 预热

```
warmup = max( trendPeriod + trendSlopeBars,
              swingLookback, consolidationLookback,
              reversalLookback, exitBreakLookback,
              atrPeriod, volumePeriod ) + confirmBars + 1
```

`backtest.js` 用 `strategy.prepare(bars).warmup` 校验样本量，与其余策略一致。

---

## 6. 与引擎契约的对齐

| 契约 | livermore 实现 | 说明 |
| --- | --- | --- |
| `id` | `'livermore'` | 注册表键，CLI/工具/Web 通用 |
| `params` | `normalizeLivermoreParams` 的结果，另补 `maxUnits`（`simulator` 直接读它） | 与 `vsa` 补 `maxUnits: 1` 同理 |
| `prepare(bars)` | 返回 `{ atr, trend, trendSlope, upper, lower, volBase, range, warmup }` | 每根只算一次，禁止在 `entrySignal` 里重算序列 |
| `entrySignal(i, bars, series)` | 5.1 / 5.2，返回 `{level, mode}` 或 `null` | `simulator` 用它填 `pending.label` 与成交原因 |
| `exitSignal(i, bars, series)` | 5.6 的 2–6 条 | 状态闭包：`highestClose` / `barsHeld` |
| `addLevel(lastEntryPrice, N)` | `lastEntryPrice + addOnAtrMultiple × N` | 5.5 |
| `stopLevel(entryPrice, N)` | `entryPrice − stopAtrMultiple × N`，并在此累计 `state.units` | 5.4 / 5.5 实现要点 |
| `sizeUnit({equity, price, atrValue, cash, lotSize})` | 5.7 | 金字塔递减 |

纯函数约束：不读配置、不读时钟、不做 IO；参数校验失败抛错（`registry.validateParams` 转成工具错误）。

---

## 7. 配置落位

### 7.1 `config/strategy/strategy.json` 新增段

```json
{
"strategies": {
  "livermore": {
    "enabled": true,
    "params": {
      "entries": "continuation",
      "entryTrigger": "close",
      "breakoutAtrMultiple": 0.25,
      "confirmBars": 1,
      "closeUpperFraction": 0.6,
      "volumeConfirm": true,
      "volumePeriod": 20,
      "volumeMultiple": 1.5,
      "requireConsolidation": true,
      "consolidationLookback": 20,
      "consolidationMinBars": 10,
      "consolidationMaxAtrMultiple": 3,
      "reversalLookback": 30,
      "trendPeriod": 150,
      "trendSlopeBars": 20,
      "swingLookback": 20,
      "atrPeriod": 20,
      "atrMethod": "wilder",
      "riskPerUnitPct": 1,
      "maxPositionPct": 100,
      "maxUnits": 4,
      "probeFraction": 0.5,
      "addOnAtrMultiple": 1,
      "addScale": 0.6,
      "stopAtrMultiple": 2,
      "maxLossPct": 10,
      "stopMode": "last_entry",
      "volTargetPct": 0,
      "exitOnKeyPointBreak": true,
      "exitBreakLookback": 10,
      "exitOnTrendBreak": false,
      "trailingAtrMultiple": 3,
      "maxHoldBars": 0,
      "timeStopMinGainAtr": 1,
      "extensionAtrMultiple": 0
    }
  }
}
}
```

### 7.2 同步位置

| 位置 | 改动 |
| --- | --- |
| `config/strategy/strategy.json` | 新增 `strategies.livermore` |
| `lib/infra/base/config.js` `DEFAULTS.strategy.strategies` | 同结构默认值（与 JSON 逐字段一致，测试会比对） |
| `lib/domain/strategy/registry.js` | 新增 `LIVERMORE_PARAM_SPECS` + `STRATEGIES.livermore = { id, name, description, defaults: LIVERMORE_DEFAULTS, normalizeParams, create, paramSpecs }` |
| `lib/domain/strategy/livermore.js` | 新增规则集（`LIVERMORE_DEFAULTS` / `normalizeLivermoreParams` / `createLivermore`） |
| `lib/domain/strategy/indicators.js` | 新增 `priorRange(bars, period)`（`U/L/箱高/count` 一次扫描） |

三层覆盖优先级沿用不变：`DEFAULTS.strategy` → bundle `config/strategy/strategy.json` → `<workspace>/config/strategy/strategy.json` → 调用 `params`。

---

## 8. 调用链（与现有策略完全一致）

```
invest_strategy_run / CLI strategy-run / POST /invest/api/strategy/run
  → lib/application/strategy/params.js  assembleRunArgs（ticker/窗口/资金/params 校验）
  → lib/domain/strategy/backtest.js     paramsHash 内容寻址（含 engineVersion + simulatorVersion）
  → lib/infra/futu/kline.js             日线（K_DAY + QFQ）→ fin_kline 缓存
  → registry.getStrategy('livermore').create(params)
  → simulator.simulate({ bars, strategy, capital, costs, lotSize, market })
  → metrics.computeMetrics / periods 分周期切片
  → fin_backtest_run 落库（run_id = bt_ + paramsHash 前 16 位）
  → interaction（工具 JSON / CLI JSON / Markdown 报告）
```

无需新增表、无需改门面：`fin_backtest_run.strategy` 已存字符串 id，`params_json` 存生效参数。

---

## 9. 测试计划（落地时执行）

| 用例 | 断言 |
| --- | --- |
| `strategy-livermore.test.js` · 参数校验 | 超范围 `stopAtrMultiple` / 未知 `entries` 抛错；缺省字段回填 `LIVERMORE_DEFAULTS`；`maxLossPct=0` 不拦截 |
| · 持续关键点 | 构造「整固 → 放量收强突破前高」合成 bar，应当根给出 `{mode:'continuation'}`；去掉量能 → 无信号；箱体高度超限 → 无信号 |
| · 反转关键点 | 构造「下跌 → 突破反弹高点」合成 bar，`entries='reversal'` 时给出 `{mode:'reversal'}`；`entries='continuation'` 时不给出 |
| · 时间确认 | `confirmBars=3` 时突破当根无信号，第 3 根站稳后才有；中途收回关键点下方则 `armed` 清空 |
| · 关键点冻结 | 入场后人为把 bar 序列造出「更低低点但收盘未破冻结低点」，不得离场；收盘破 `state.exitKeyPoint` 才离场 |
| · 金字塔 | `maxUnits=4 / probeFraction=0.5 / addScale=0.6` 下，第 1 单位为主仓 0.5，后续单位规模严格递减且成交价逐级抬高 |
| · 10% 规则 | 构造 `stopAtrMultiple × N[i] / close[i] > 0.1` 的场景，`entrySignal(i, …)` 返回 `null`；把 `maxLossPct` 设为 0 后同场景返回信号 |
| · 移动止损 / 时间止损 | 各自构造触发与不触发两组 |
| · 撮合对齐 | 与 `simulator` 集成：信号 `i` → 成交 `i+1` 开盘价 × (1 ± 滑点) |
| `tests/architecture-layers.test.js` | `livermore.js` 加入 `STRATEGY_PURE_MODULES`，纯度扫描不得出现越层 import |
| 三处硬编码策略清单 | `tests/strategy-engine.test.js:45`、`tests/strategy-trend-meanrev.test.js:210`、`tests/strategy-vsa.test.js:72` 的 `assert.deepEqual(ids, ['meanrev','trend','turtle','vsa'])` 需补 `'livermore'`（排序后为 `['livermore','meanrev','trend','turtle','vsa']`） |
| 参数规格与默认值 | `strategy-detail` 返回 35 条 `paramSpecs`；`config/strategy/strategy.json` 与 `lib/infra/base/config.js` 的 `DEFAULTS.strategy.strategies.livermore` 逐字段一致 |
| `npm test` | 全绿（尤其架构测试不得因新 import 破防） |

---

## 10. 落地清单（已完成，2026-12-07）

| 顺序 | 文件 | 动作 |
| --- | --- | --- |
| P1 | `lib/domain/strategy/livermore.js` | 新增：默认值、参数校验、规则集 |
| P2 | `lib/domain/strategy/indicators.js` | 新增 `priorRange` |
| P3 | `lib/domain/strategy/registry.js` | 新增 `LIVERMORE_PARAM_SPECS` + 注册项 |
| P4 | `config/strategy/strategy.json`、`lib/infra/base/config.js` | 新增 `strategies.livermore`（两处逐字段一致） |
| P5 | `tests/strategy-livermore.test.js`、`tests/architecture-layers.test.js` | 新增用例 + 纯模块清单补 `livermore.js` |
| P6 | `README.md`、`skills/invest-assistant/SKILL.md`、`docs/trading-strategy-design.md` | 工具/策略表补 `livermore` 一行（4 → 5） |

落地结果：P1–P6 全部完成；`tests/strategy-livermore.test.js` 15 用例绿，`npm test` 366 用例（350 通过、0 失败、16 跳过）。唯一偏离清单的是 P2：`priorRange` 的返回对象多了 `count` 字段（见 3.1 节）。

`ENGINE_VERSION` 建议**保持不变**（当前 1）：`paramsHash` 里含 `strategy` 字段（`backtest.js:128-143`），新增策略不可能与旧 run 撞 hash，因此 +1 只会白白作废 turtle/vsa/trend/meanrev 的缓存。落地时在提交说明里注明「新增策略，未改既有规则语义，故不升 engineVersion」。

---

## 11. 风险与待确认

| 风险 | 说明 | 缓解 |
| --- | --- | --- |
| 关键点定义过于简化 | 原著强调「整数关口 / 历史心理价位」，本稿用 N 日极值近似 | `swingLookback` 可调；后续可加 `roundNumberWeight`（整数关口加分项），当前不引入 |
| 反转关键点逆势交易 | 与主趋势反向，样本少、胜率依赖趋势转折识别 | 默认 `entries='continuation'`；反转需显式开启 |
| `confirmBars > 1` 抬高入场价 | 等待确认会牺牲部分利润 | 默认 1（当根确认），按标的再调 |
| 10% 规则可能过滤掉高波动标的的全部信号 | ATR 大的标的止损距离天然接近 10%，`entrySignal` 会返回 `null` | `maxLossPct` 可调、可设 0 关闭；被拒信号不留 `warnings`（撮合层只对「有信号但买不起」告警），审计靠「关键点被穿越但无成交」的根数统计 |
| 日线近似 | 盘中路径未知、盘中触及按收盘口径近似 | 复用现有简化声明，写入报告风险提示 |
| 前复权数据口径 | QFQ 会在除权后改写历史价格，回测结果与真实成交价存在偏差 | 沿用现有 `kline.autype` 配置，不额外处理 |

**待确认决策（落地后仍待用户裁定；当前一律取设计稿默认值，未对样本做拟合）**：

1. `trendPeriod` 默认 150 是否合适（利弗莫尔「主要趋势」在本项目的日线口径下）；备选 200。注：预热 `trendPeriod + trendSlopeBars + confirmBars + 1 = 172` 根，占 `kline.maxCount = 1000` 根（约 4 年日线）的 17%；回测窗口短于 1 年时样本会明显偏少，落地验收时应确认默认窗口（`backtest.maxWindowYears`）下的有效根数。
2. 反转关键点是否要求「突破后回抽不破」二次确认（当前设计未含，做二次确认需要额外状态机与更长预热）。
3. `probeFraction=0.5` + `addScale=0.6` 的金字塔递减是否过陡（4 单位合计 0.5 + 0.6 + 0.36 + 0.216 ≈ 1.68 倍满仓规模，且最后一单位仅为满仓规模的 0.216 倍，可能小到不足 1 手而在低波动标的上被跳过）。

---

## 12. 与既有策略的差异一览

| 维度 | turtle | vsa | trend | meanrev | **livermore** |
| --- | --- | --- | --- | --- | --- |
| 入场依据 | 唐奇安通道突破 | 逐根供需度量 | 均线/动量 | 布林带/RSI | **关键点穿越 + 整固 + 量能 + 时间确认** |
| 趋势过滤 | 无 | 可选 | 判定即趋势 | 可选 | **强制（主趋势均线 + 斜率）** |
| 加仓 | 0.5N 等规模金字塔 | 无 | 无 | 无 | **N 倍间距金字塔，规模递减** |
| 止损 | 2N | 信号低点 − 0.25N | 3N / 吊灯 | 3N | **2N + 10% 规则前置否决** |
| 离场 | 10 日反向通道 | VSA 供需反转 | 条件失效 | 中轨/RSI/时间 | **冻结关键点破坏 + 移动 + 时间 + 过热** |
| 单笔最大风险 | 1% | 1% | 2% | 2% | **1% 且 ≤10% 止损距离** |
