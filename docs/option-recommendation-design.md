# 期权交易组合推荐 设计方案

- 版本：v0.3（已实施完成）
- 日期：2026-12-12
- 目标仓库：`dsh-invest-assistant`（当前 0.9.7）
- 需求来源：用户给定「未来某日某股票预期价格 + 信心指数（0–100）」，基于当前与前几日期权量价数据，用凯利公式给出期权交易组合建议。
- 状态：**已实施**（代码、测试、文档均已落地；见第 9 节各 Phase 的完成情况）。

## 变更记录

| 版本 | 变更 |
| --- | --- |
| v0.4 | P5 真机冒烟完成，发现并修复 3 个 SDK 契约缺陷（`get_option_quote` 入参不匹配、delta 过滤丢弃全部 PUT、希腊值 `tau` 用错误基准）；补 `tests/python/test_fetch_option_chain_json.py`（5 例）+ `tests/option-facade.test.js` 2 例回归；`option-facade` 由 15 例增至 17 例。详见 9.1。 |
| v0.3 | 实施完成：① 测试落地为 `tests/option-domain.test.js`（40 例）+ `tests/option-facade.test.js`（15 例），原计划的 7 个分文件合并为 2 个；② `web-api.test.js` 的路由清单同步新增四条 option 路由；③ 修正 `renderOptionRuns` 空态文案重复前缀；④ 第 8/9 节按实际落地更新。 |
| v0.2 | ① 推荐策略由「input / classic 两种」扩为**策略族并行**：`input`、`vertical`、`straddle`、`strangle`、`iron_condor`、`butterfly`、`classic`（自动编排），见 3.5；② **不新增任何数据表**，期权链/快照/推荐运行改为工作空间 JSON 文件持久化，合约历史日 K 复用 `fin_kline`，见第 5 节；③ 新增 `invest_option_strategies` 清单工具；④ 已实测本机 OpenD 具备期权行情权限，P5 降级条款保留但不再是主要路径。 |
| v0.1 | 初稿（待确认）。 |

---

## 1. 目标与范围

### 1.1 目标

新增「期权」领域，沿用主仓既有的四层目录（`lib/` 下仍只有 `application/domain/infra/interaction`）：

| 需求部件 | 职责 | 落位（RANK） |
| --- | --- | --- |
| 基础期权数据获取 | 到期日、期权链、合约快照（IV/希腊值/量仓）、合约历史日 K，归一化入库 | `lib/infra/futu/option.js`（4） |
| 期权数据领域 | 链与量价快照的 build/query/forceBuild | `lib/domain/option/chain.js`（3） |
| 期权交易推荐领域 | 信心 → 概率分布 → 组合期望 → 凯利分数 → 建议；多种推荐策略 | `lib/domain/option/*`（3） |
| 业务接口 | 入参解析、结果信封、工具/路由注册 | `lib/application/option/`（2） |
| 展示 | Markdown 报告、CLI、Web JSON API | `lib/interaction/`（1） |

### 1.2 本期范围

1. 单标的期权链采集（含到期日枚举、行权价与 delta 分档）。
2. 推荐策略 **并行策略族**（见 3.5），按用户输入形态各取所需：
   - `input`：基于用户输入的「目标日 + 目标价 + 信心分」的凯利最优推荐（单腿 + 组合）。
   - 经典组合族（与 `input` **平行**、彼此独立）：`vertical`（垂直价差：牛市看涨价差 / 熊市看跌价差）、`straddle`（跨式）、`strangle`（宽跨式）、`iron_condor`（铁鹰式）、`butterfly`（蝶式）。
   - `classic`：编排器策略，按 IV 环境在经典组合族之间择优（不新增候选，只挑族）。
   - 全部策略走同一套凯利打分，输出可直接比较。
3. 凯利公式打分：胜率 `p`、赔率 `b`、分数凯利 `f*`、建议张数、最大盈亏、盈亏平衡点。
4. 结果持久化，同参数可复用、可复现。
5. 门面：`invest_option_*` 工具 + CLI + Web JSON API + Markdown 报告。

### 1.3 非目标（本期不做）

- 不接实盘、不下单。
- 不做期权组合保证金/组合保证金优惠的精算（用保守的最大亏损口径）。
- 不做持仓管理、到期滚动、Delta 对冲。
- 不做 Web 图表页面（与 `strategy` 一致，Web 只出 JSON + Markdown 文本）。
- 不引入第三方运行时依赖、不加构建步骤。
- 不做期权快照的分钟级采集（日粒度足够）。
- **不新增数据库表**（详见第 5 节）。

---

## 2. 业务语义

### 2.1 输入

| 参数 | 说明 | 必填 |
| --- | --- | --- |
| `ticker` | 标的，如 `AAPL` / `00700` / `600519` | 是 |
| `targetDate` | 预测日 `YYYY-MM-DD`（未来） | 是 |
| `targetPrice` | 目标日该股票预期价格（标的计价货币） | 是 |
| `confidence` | 信心指数 0–100：90 非常有信心 / 80 相当有信心 / 70 比较有信心 / 60 信心较低 | 是 |
| `capital` | 可投入资金（可选，缺省取配置） | 否 |
| `strategy` | 策略族：`input`（默认）/ `vertical` / `straddle` / `strangle` / `iron_condor` / `butterfly` / `classic` / `all`，见 3.5 | 否 |
| `expiry` | 指定到期日（可选，缺省按规则自动选） | 否 |
| `maxLossPct` | 单次最大亏损占资金比例（可选） | 否 |

`targetPrice` / `confidence` 的必填性随 `strategy` 变化：`input` 族必填；其余族可不填（`vertical` / `butterfly` 给了 `targetPrice` 时精度更高）。

### 2.2 输出（每个推荐候选）

策略族、腿明细（合约代码 / 方向 / 张数 / 权利金 / IV / delta）、净成本（负值为净收入）、最大盈利、最大亏损、盈亏平衡点、胜率 `p`、赔率 `b`、凯利分数 `f*`、建议采用分数、建议张数、期望收益率、流动性/波动率过滤说明、推荐理由、风险警告。

### 2.3 关键语义决定

1. **预测日 ≠ 到期日**：用户预测的是 `targetDate` 那天的股价，推荐默认按「在 `targetDate` 平仓」估值（剩余时间价值按 Black-Scholes 折算），而不是持有到期的内在价值。到期日选 `targetDate` 之后最近的可用到期（`expiryPolicy: nearest_after`），保证 `targetDate` 时合约仍有时间价值。
2. **信心指数 = 分位数**：`confidence` 解释为「标的价格在 `targetDate` 达到（或超过）`targetPrice` 的主观概率」，90 分即用户认为有 90% 把握。这样凯利公式的 `p` 有明确来源，而不是凭空拍一个胜率。
3. **市场概率 vs 用户概率**：`targetDate` 时刻的客观分布由市场年化波动率 `σ`（默认 ATM 隐含波动率）给出；用户信心只平移分布中位数，不改变 `σ`。两者的差异就是本次推荐的 alpha 来源；若用户观点与市场分布几乎一致，所有候选的凯利分数都会接近 0，此时输出「无优势、不建议交易」是正确结果。
4. **只做有界风险**：裸卖期权（无限亏损）默认禁止；卖方仅允许价差/铁鹰等有界组合。

---

## 3. 核心算法

### 3.1 概率分布（信心分 → 分布）

设现价 `S0`（当日快照）、预测日 `targetDate`、预测日到期的年化剩余时间 `τ = (targetDate - today) / 365`、年化波动率 `σ`。

标的在 `targetDate` 的价格服从对数正态：

```
ln(S_T / S0) ~ N( (μ - σ²/2) τ , σ² τ )
```

用信心分校准漂移 `μ`。看涨观点（`targetPrice > S0`）：

```
P(S_T ≥ targetPrice) = confidence / 100
⇒ ln(targetPrice / S0) = (μ - σ²/2) τ + σ√τ · z,   z = Φ⁻¹(1 - confidence / 100)
```

解出

```
μ = [ ln(targetPrice / S0) + σ²τ/2 - σ√τ · z ] / τ
```

看跌观点（`targetPrice < S0`）同理，用下侧概率 `P(S_T ≤ targetPrice) = confidence / 100`，`z = Φ⁻¹(confidence / 100)`。

> 注意 `z` 的符号方向：目标价是「对数分布上的分位数」。看涨时 `targetPrice` 位于上尾，其分位是 `1 - confidence`（信心 90 分对应 −1.28σ），所以用 `Φ⁻¹(1 - confidence)`；看跌时目标价位于下尾，分位就是 `confidence` 本身。两者不可对调。

工程约束：

- `Φ⁻¹` 用有理逼近实现（Acklam 或 Moro 逆正态），纯函数、无依赖；`Φ` 用 `erf` 级数/Abramowitz-Stegun 近似。数值精度 1e-7 足够。
- **漂移上限保护**：若算出的 `μ` 超过 `kelly.driftCapAnnualPct`（默认 150%/年），说明「信心分 × 目标价」隐含了不切实际的年化漂移，直接给出警告并按上限截断，同时把该警告写入结果 `warnings`（不静默通过）。
- `confidence < 50` 视为无方向信心：`input` 策略拒绝（提示改用 `classic`），避免方向被反推成噪声。

### 3.2 组合估值（在 targetDate 平仓）

对每个候选组合，在价格网格 `S_i`（默认 `kelly.gridPoints = 1000` 点，区间 `[0.2·S0, 5·S0]`，对数等距）上计算：

```
权重        w_i = φ(ln(S_i/S0)) 归一化
单腿价值     V_i(leg) = BlackScholes(S_i, K, r, σ_leg, 剩余到期时间 = expiry - targetDate, type)
组合价值     P_i = Σ_leg ( +1 · V_i(买入腿) - 1 · V_i(卖出腿) ) · multiplier
每张损益     R_i = P_i - netCost        （netCost = 建仓净支出，卖出腿为负）
```

- 剩余到期时间不足 1 天时退化为内在价值，避免 BS 在 `τ→0` 的数值噪声。
- `σ_leg` 优先用该合约快照的 `implied_volatility`，缺失时退化到 ATM IV 再退化到 HV。
- 无风险利率复用 `config.strategy.backtest.riskFreeRatePct`（默认 2%），不新增重复配置。

由网格直接得到凯利公式所需的两项：

```
p  = Σ_{R_i > 0} w_i                                  （胜率，含平局的 0 值计入亏损侧）
b  = ( Σ_{R_i > 0} w_i · R_i / |netCost| ) / p - 1     （净赔率：平均盈利幅度 / 建仓成本 - 1）
E  = Σ_i w_i · R_i / |netCost|                         （期望收益率）
```

### 3.3 凯利公式

```
f* = ( p (b + 1) - 1 ) / b = p - (1 - p) / b
```

- `f* ≤ 0` → 该组合无正期望，直接不推荐（进入 `rejected` 列表并注明原因）。
- **分数凯利**：实际建议 `f = clamp(f* × kelly.fraction, 0, kelly.maxFraction)`，默认 `fraction = 0.25`（四分之一凯利）、`maxFraction = 0.35`。理由：`p` 与 `b` 来自模型假设，误差会被全凯利放大到爆仓；分数凯利是工程上必要的稳健化。
- 卖方/信用组合（`netCost < 0`）：分母改用 **最大亏损**（`|最大亏损|`）而非建仓成本，`R_i = -(P_i - netCost)/|maxLoss|`，公式不变。这是凯利在「有保证金约束的卖出头寸」上的标准处理。
- 建议张数：`contracts = floor( capital × f / |每张最大亏损| )`，并受 `lot_size`（合约乘数）与 `minContracts = 1` 约束；不足 1 张则输出「资金不足，仅给出比例建议」。
- 期望收益排序：先按 `f*` 降序，同分按 `E` 降序，取 `kelly.topN`（默认 5）作为推荐，其余进 `candidates` 备查。

### 3.4 候选合约筛选（用「当前与前几日的期权量价数据」）

从期权链按到期日取候选，再用快照量与历史量价过滤：

| 过滤项 | 用途 | 默认 |
| --- | --- | --- |
| `daysToExpiry` | 排除临期噪音 | 距 `targetDate` 至少 1 天 |
| `delta` 区间 | 排除极虚值（彩票）与极实值（等同正股） | 0.05 – 0.95 |
| 当日成交量 / 持仓量 | 流动性下限 | `volume ≥ 10` 且 `openInterest ≥ 100` |
| 买卖价差率 `(ask-bid)/mid` | 交易成本上限 | ≤ 15% |
| 近 N 日成交量趋势 | 资金关注度（量比 = 近 3 日均量 / 前 10 日均量） | 记录，不硬过滤 |
| IV 相对 HV 溢价 | 判断「期权贵不贵」：买方策略要求 IV 不显著高于 HV，卖方策略反之 | 见下方说明 |
| 近 N 日 IV 变化 | IV 抬升/回落趋势，作为买/卖方向的辅助证据 | 记录 |

「前几日的期权量价数据」在本设计里由两条数据线提供：

1. **合约历史日 K**（收盘价、成交量），落 `fin_kline`（`ticker` = 期权代码，`ktype = K_DAY`）—— 复用现有表与读写方法，不新增表。
2. **合约日快照**（IV、希腊值、持仓量、中间价），`fin_kline` 没有这些字段，落工作空间 JSON 文件 `<workspace>/option/snapshots/<TICKER>/<expiry>/<tradeDate>.json`（见 5.1），一天一份、按 `option_code` 索引。

若 OpenD 无期权历史 K 线权限，降级为「仅当日快照 + 标的 HV」，并在 `warnings` 明确说明（不静默降级）。

### 3.5 推荐策略族（并行）

统一注册表 `lib/domain/option/strategies.js`（与 `lib/domain/strategy/registry.js` 同构）：

```
OPTION_STRATEGIES = {
  input:       { id, name, description, defaults, paramSpecs, buildCandidates(ctx) },
  vertical:    { id, name, description, defaults, paramSpecs, buildCandidates(ctx) },
  straddle:    { id, name, description, defaults, paramSpecs, buildCandidates(ctx) },
  strangle:    { id, name, description, defaults, paramSpecs, buildCandidates(ctx) },
  iron_condor: { id, name, description, defaults, paramSpecs, buildCandidates(ctx) },
  butterfly:   { id, name, description, defaults, paramSpecs, buildCandidates(ctx) },
  classic:     { id, name, description, defaults, paramSpecs, buildCandidates(ctx) }
}
```

七个策略**地位平行**、各自独立生成候选，互不依赖；`classic` 是编排器（挑选族，不产新模板）。`strategy` 入参可取任一 id，或用 `all` 一次性跑全族并统一排名。

| 策略 | 何时用 | 候选模板 | 依赖用户输入 |
| --- | --- | --- | --- |
| `input` | 用户给了目标日/目标价/信心分 | 目标价附近与略微虚值的单腿 Call/Put（delta 0.30/0.50/0.70 三档）＋ 方向性价差 ＋ 跨式/宽跨 | 是（方向 + 信心） |
| `vertical` | 有方向但不想付纯权利金；或想压低成本 | 牛市看涨价差（买低 K 卖高 K）、熊市看跌价差（买高 K 卖低 K），同到期 | 方向可选：有 `targetPrice` 用方向定价，无则按近 N 日量价趋势 |
| `straddle` | 预期大幅波动但方向不明 | 同 K 的买 Call + 买 Put（ATM） | 否 |
| `strangle` | 同上但成本更低、需要更大幅波动 | 虚值买 Call + 虚值买 Put（`strangleDelta` 定腿） | 否 |
| `iron_condor` | 预期区间震荡 + IV 偏高 | 卖虚 Put + 买更虚 Put + 卖虚 Call + 买更虚 Call，四腿等宽 | 否（用 ATM IV/HV 判贵） |
| `butterfly` | 预期落在某价位附近 + IV 偏高 | 买 K1 / 卖 2×K2 / 买 K3，等距，K2 取目标价或现价 | 可选（有 `targetPrice` 时 K2 = 目标价，否则 ATM） |
| `classic` | 用户不想给方向，要「当下最适合的组合」 | 不新增模板，只做族选择：`IV/HV < ivCheapRatio` → 买方波动率组合（`straddle` / `strangle`）；`IV/HV > ivRichRatio` → 卖方有界组合（`iron_condor` / `butterfly` / 信用价差）；其余 → 方向性价差（按近 N 日量价趋势定方向，走 `vertical`） | 否 |

实现约定：

- 每个策略的 `buildCandidates(ctx)` 是**纯函数**，输入 `ctx`（现价、ATM IV、HV、目标日、目标价、信心分、候选合约池、历史量价统计、配置），输出候选组合数组；打分与筛选由 `payoff.js` / `kelly.js` 统一完成，保证七族同尺度可比。
- `classic.buildCandidates(ctx)` 内部**调用**其他策略的 `buildCandidates`（按 IV 环境挑 1–2 个族），因此它是编排而非模板复制；族可用性由 `strategies.classic.families` 与各族 `enabled` 共同控制。
- 新增策略只需在注册表加一项 + 一条 `strategies.<id>` 配置块，门面、CLI、Web、渲染自动适配。

---

## 4. 四层落位与目录

```
lib/
├── infra/                                  RANK 4
│   ├── futu/option.js                      到期日 / 期权链 / 合约快照 / 合约日 K 采集与归一化
│   └── option/store.js                     期权文件存取（链/快照/运行记录，原子写 + 保留策略）
├── domain/option/                          RANK 3
│   ├── normal.js                           Φ / Φ⁻¹ / 对数正态网格（纯函数）
│   ├── probability.js                      信心分 + 目标价 + σ → 分布（纯函数）
│   ├── payoff.js                           多腿价值、BS 折算、盈亏平衡点、最大盈亏（纯函数）
│   ├── kelly.js                            凯利分数、分数凯利、张数（纯函数）
│   ├── strikes.js                          行权价选择与合约筛选（纯函数）
│   ├── strategies.js                       七族推荐策略注册表 + classic 编排（纯函数）
│   ├── chain.js                            queryChain / buildChain / forceChain
│   └── recommend.js                        query / build / forceBuild（推荐主流程）
├── application/option/                     RANK 2
│   ├── params.js                           入参解析与校验（targetDate / targetPrice / confidence / strategy）
│   ├── tools.js                            OPTION_TOOL_SPECS（供 index.js 注册）
│   └── routes.js                           统一结果信封
└── interaction/                            RANK 1
    ├── api/cli.js                          新增 option-strategies / option-chain / option-recommend / option-runs
    ├── api/webApi.js                       挂载 4 条 option 路由
    └── view/optionMarkdown.js              Markdown 报告渲染
```

约束遵守点：

- 依赖只向下：`infra` 不感知 domain；`domain` 只用 `infra`；渲染只在 `interaction`。
- `domain/option/recommend.js` 与 `chain.js` 是仅有的两个可触达 infra（`futu/option.js`、`option/store.js`）的模块，其余（`normal/probability/payoff/kelly/strikes/strategies`）为纯函数，便于单测。
- `strategies.js` 是纯模块：七族的 `buildCandidates` 只做「从候选合约池里挑腿、拼组合」的算术，不读配置、不碰磁盘；族开关与阈值由 `ctx.settings` 注入。
- 存储：运行记录/链/快照走 `lib/infra/option/store.js` 文件层；合约日 K 走既有 `createStore().upsertKlines()`（**不直接 `new SqliteStore(...)`**）。

---

## 5. 数据模型（**不新增数据表**）

按用户确认：**`schema.js` 不追加任何表**，`fin_option_contract` / `fin_option_quote` / `fin_option_recommendation` 三张表不建。期权数据的性质是「当日快照 + 少量历史、按需重建、体量小」，用工作空间文件承载更合适：可读、可直接 diff、不需要迁移、不扩大 DB 契约。

### 5.1 文件布局（全部落在 `<workspace>/option/`）

```
<workspace>/option/
├── chains/<TICKER>/<expiry>/<YYYY-MM-DD>.json  期权链静态信息快照（按到期日分文件，同日多到期日互不覆盖）
│     { ticker, market, code, capturedAt, expiries: [...],
│       contracts: [{ optionCode, name, optionType, strikePrice, strikeTime,
│                     lotSize, expirationCycle, suspension, stockOwner }] }
├── snapshots/<TICKER>/<expiry>/<tradeDate>.json
│     当日合约量价快照（IV / 希腊值 / 量仓 / 买卖价）
│     { ticker, expiry, tradeDate, capturedAt,
│       quotes: [{ optionCode, lastPrice, midPrice, bid, ask, volume,
│                   openInterest, impliedVolatility, delta, gamma, vega, theta, rho,
│                   daysToExpiry }] }
└── runs/<runId>.json                        推荐运行记录（内容寻址，可复用）
      { runId, ticker, market, strategy, targetDate, targetPrice, confidence,
        expiry, spot, sigmaPct, driftPct, capital, params, paramsHash, dataHash,
        engineVersion, status, createdAt, warnings, recommendations: [...], rejected: [...] }
```

- **历史量价**：合约日 K 复用现有 `fin_kline`（`ticker` = 期权代码，`ktype = K_DAY`），直接走 `upsertKlines` / `listKlines`，不新增表、不新增方法。`snapshots/` 的按日文件正好补齐 `fin_kline` 缺的 IV / 希腊值 / 持仓量字段，「前几日的期权量价」＝ `fin_kline`（价格与成交量）+ `snapshots/` 近 N 日文件（IV 与量仓）。
- **清理策略**：`snapshots/` 每个到期日最多保留 `history.quoteDays`（默认 10）份日文件；`runs/` 按 ticker 保留最近 `recommend.keepRuns`（默认 50）份，超出按 `createdAt` 升序删除。清理只在 `build`/`forceBuild` 收尾时触发，`query` 不动磁盘。
- **写入**：统一用 `lib/infra/base/util.js` 的 `writeJsonAtomic`（tmp + rename），路径由 `pathsFor()` 新增的 `option` 系列字段派生，不在别处拼路径。
- **`runId`**：`'opt_' + sha256(canonicalJson({ticker, targetDate, targetPrice, confidence, strategy, params}))[:16]`；`dataHash` 取「标的快照 + 选中到期日 + 合约快照集合」的指纹，两者与 `engineVersion` 全等即命中复用（与 `strategy/backtest.js` 同一套内容寻址约定）。
- **为什么不用数据库**：这三类数据都是「一次采集、短期可弃、按标的天然分片」，SQLite 的唯一收益是查询速度，而单标的期权链 ≤ 数百行、推荐运行 ≤ 50 条，读文件毫秒级；代价却是一份 schema 声明、两套方言实现、一次迁移和一堆测试。文件方案完全避免这些。
- **并发**：`runs/<runId>.json` 文件名即主键，重复写入是幂等覆盖；无跨进程锁需求（同 `earnings-call` / `diagnosis` 的既有约定）。

---

## 6. 配置（`config/option/option.json` + `DEFAULTS.option`）

```json
{
  "chain": {
    "expiryWindowDays": 60,
    "expiryPolicy": "nearest_after",
    "maxStrikesPerSide": 12,
    "deltaMin": 0.05,
    "deltaMax": 0.95,
    "minVolume": 10,
    "minOpenInterest": 100,
    "maxSpreadPct": 15,
    "maxContracts": 40,
    "subscribeDelayMs": 1200,
    "timeoutMs": 180000
  },
  "history": {
    "quoteDays": 10,
    "klineDays": 20,
    "enabled": true,
    "maxAgeDays": 1
  },
  "kelly": {
    "fraction": 0.25,
    "maxFraction": 0.35,
    "gridPoints": 1000,
    "volSource": "iv",
    "ivBlendWeight": 0.7,
    "driftCapAnnualPct": 150,
    "minExpectedReturn": 0.05,
    "topN": 5,
    "minContracts": 1
  },
  "strategies": {
    "input": { "enabled": true, "deltaTiers": [0.3, 0.5, 0.7] },
    "vertical": { "enabled": true, "widthTiers": [1, 2, 3], "shortDelta": 0.3 },
    "straddle": { "enabled": true },
    "strangle": { "enabled": true, "putDelta": 0.3, "callDelta": 0.3 },
    "iron_condor": { "enabled": true, "shortDelta": 0.25, "wingDelta": 0.1, "wingWidthPct": 2 },
    "butterfly": { "enabled": true, "wingWidthPct": 3 },
    "classic": { "enabled": true, "families": ["vertical", "straddle", "strangle", "iron_condor", "butterfly"] }
  },
  "recommend": {
    "defaultCapital": 100000,
    "maxLossPct": 5,
    "allowNakedShort": false,
    "keepRuns": 50,
    "ivCheapRatio": 0.9,
    "ivRichRatio": 1.1,
    "trendLookbackDays": 5
  }
}
```

- `strategies.<id>.enabled` 是各族的总开关（缺省全开）；`recommend.strategies` 这个名字不再使用，避免与顶层 `strategies` 混淆。
- `classic.families` 列出编排器可挑选的族，缺省 = 除 `input` 外的全部经典族（`input` 依赖用户方向，不能被编排器替用户选）。
- 新增参数一律走配置（`lib/infra/base/config.js` 的 `DEFAULTS.option` + `loadConfig` 读取 + `configSource.option`），JS 内不写死阈值；风险利率、交易日/年等复用 `config/strategy/strategy.json`。

---

## 7. 接口

### 7.1 工具（`index.js` 注册，实现全在 application 层）

| 工具 | 作用 |
| --- | --- |
| `invest_option_strategies` | 列出可用的推荐策略族（id / 名称 / 说明 / 默认参数 / 是否依赖用户输入） |
| `invest_option_chain` | 采集/查询标的期权链与合约量价快照（`build` / `force` / 纯查询） |
| `invest_option_recommend` | 核心：入参 `ticker/targetDate/targetPrice/confidence/capital/strategy/expiry` → 凯利推荐报告；`strategy` 可传任一策略 id 或 `all`（并行跑全族统一排名） |
| `invest_option_runs` | 查询历史推荐（按 `runId` 取明细，或按 `ticker` 列表） |

`invest_option_recommend` 的 `strategy` 语义：

| 取值 | 行为 | 用户输入要求 |
| --- | --- | --- |
| `input`（默认） | 只跑 `input` 族 | `targetDate` / `targetPrice` / `confidence` 必填 |
| `vertical` / `straddle` / `strangle` / `iron_condor` / `butterfly` | 只跑该族 | 均可不填；`vertical` / `butterfly` 给了 `targetPrice` 时精度更高 |
| `classic` | 编排器按 IV 环境挑族 | 均可不填 |
| `all` | 全族并行，同一张表统一排名 | `targetPrice` / `confidence` 可缺省（缺省时 `input` 族自动跳过） |

### 7.2 CLI

```
node lib/interaction/api/cli.js option-strategies
node lib/interaction/api/cli.js option-chain --ticker AAPL [--expiry 2026-12-31] [--force]
node lib/interaction/api/cli.js option-recommend --ticker AAPL --date 2026-12-31 --price 220 --confidence 80 [--capital 100000] [--strategy input|vertical|straddle|strangle|iron_condor|butterfly|classic|all] [--expiry 2027-01-15]
node lib/interaction/api/cli.js option-runs --ticker AAPL [--run opt_xxx]
```

### 7.3 Web JSON API

```
GET /invest/api/option/strategies
GET /invest/api/option/chain?ticker=AAPL&expiry=2027-01-15&force=1
GET /invest/api/option/recommend?ticker=AAPL&date=2026-12-31&price=220&confidence=80&capital=100000&strategy=all
GET /invest/api/option/runs?ticker=AAPL&runId=opt_xxx
```

返回统一 `{ok, ...}` 信封；`recommend` 额外带 `markdown` 字段（渲染在 interaction 层）。参数错误 400，无数据 404，与现有 `strategy` 路由一致。

### 7.4 报告结构（Markdown）

1. 输入与市场快照（现价、预测日、目标价、隐含涨幅、信心分、ATM IV、HV、IV/HV）。
2. 校准后的分布摘要（隐含年化漂移、目标价被超越的概率、分布分位数表）。
3. 推荐 Top N 表（策略族、腿、成本、最大盈亏、盈亏平衡、p、b、f*、建议张数、期望收益）。
4. 按策略族分组的横向对比（同一标的同一到期日，七族各自最优候选的 f* / E 对照）。
5. 每个推荐的推荐理由与风险提示。
6. 被拒候选与原因（流动性不足/无正期望/资金不足/该族不适用）。
7. 免责声明。

---

## 8. 测试计划（只跑相关用例）

实际落地为两个测试文件（原计划的 7 个分文件按「纯计算 / 门面」两轴合并，避免为每个小模块建文件）：

| 测试 | 覆盖 |
| --- | --- |
| `tests/option-domain.test.js`（40 例） | `normal.js` 的 `Φ` / `Φ⁻¹` 精度与对称性；信心分→漂移（`confidence=90` 时 `P(S_T ≥ P) ≈ 0.90`）与漂移上限截断警告；凯利边界（`b→0`、`p=1`、`f*<0`）与分数凯利/上限；`payoff.js` 五种结构的最大盈亏、盈亏平衡、BS 剩余价值退化；`strikes.js` 合约池构建与流动性筛选、`atmIv` 取近价行权价的中位数；`strategies.js` 七族的候选形态与注册表自检（`input` 是唯一 `requiresInput` 的族）|
| `tests/option-facade.test.js`（15 例） | 注入合成期权链与日线，端到端跑 `runRecommendation`（排序、方向、达标概率、别名参数 `targetDate`/`targetPrice`）、`classic` 无观点运行、`input` 缺输入/低信心报错、`cached` 复用、`runsPayload` 列表与按 runId 取明细、未知 runId 与空链的 not-found 形状；工具描述（四个工具、`recommend` 必带 price/confidence）与 CLI 命令名一致 |
| `tests/architecture-layers.test.js` | `DOMAIN_ROLES` 增加 `option`（`queryRecommendations` / `buildRecommendation` / `forceBuildRecommendation`）并纳入 `LIFECYCLE_DOMAINS`；`lib/` 目录仍为 4 个 |
| `tests/web-api.test.js` | 路由注册清单增加 `/invest/api/option/*` 四条 |
| `tests/db-schema.test.js` | **不改**（本次不新增表，schema 未触碰） |

注：`node --test <files>` 在部分受限环境会因 `spawn EPERM` 失败，逐个 `node tests/xxx.test.js` 直接跑即可。

---

## 9. 实施阶段

| Phase | 内容 | 交付 | 状态 |
| --- | --- | --- | --- |
| P0 | `config/option/option.json` + `DEFAULTS.option` + `configSource.option` + `pathsFor()` 增加 `option` 目录字段 | 配置与目录就绪（**不碰 schema**） | ✅ |
| P1 | `scripts/fetch_option_chain_json.py` 侧车 + `lib/infra/futu/option.js`（含 `lib/infra/option/store.js` 文件读写） | 期权数据可取可查 | ✅ |
| P2 | 纯函数模块 `normal/probability/payoff/kelly/strikes` + 单测 | 算法内核可信 | ✅ |
| P3 | `domain/option/strategies.js`（七族 + `classic` 编排）+ `chain.js` + `recommend.js`（含数据指纹复用） | 领域能力完整 | ✅ |
| P4 | `application/option/*` + `interaction`（Markdown/CLI/Web）+ `index.js` 注册 + README/SKILL + 架构测试 | 门面可用 | ✅ |
| P5 | 真机验证（本机 OpenD 已确认有期权权限） | 端到端冒烟 | ✅ 已完成（发现并修复 3 个 SDK 契约缺陷，见 9.1） |

侧车脚本设计要点（与 `fetch_kline_json.py` 完全同构，沿用「stdout 最后一行 JSON」协议）：

- `fetch_option_chain_json.py <code> [--expiry DATE] [--expiry-policy nearest_after] [--option-type ALL] [--max-contracts N] [--quote-days N] [--output PATH]`
- 内部顺序：`get_option_expiration_date` → 选定到期日（默认最近 ≥ 给定日期） → `get_option_chain`（带 `OptionDataFilter` 在服务端就按 delta / OI / 成交量过滤）→ 选中合约 → `get_market_snapshot` 分批（默认 50 个/批）取每份合约的量价 → 可选 `request_history_kline` 取合约近 N 日日 K。
- 一次调用输出两份文档：链（`chains/...`）+ 当日快照（`snapshots/...`），由 JS 侧（`lib/infra/futu/option.js`）落到工作空间；侧车只写 `temp/` 下的中转文件。
- 错误码复用现有约定并新增：`OPTION_EXPIRY_EMPTY`、`OPTION_CHAIN_EMPTY`、`OPTION_QUOTE_EMPTY`、`OPTION_NO_PERMISSION`（无期权行情权限）。

### 9.1 P5 真机冒烟发现并修复的缺陷

真机（AAPL / 2027-01-15）冒烟暴露了三处只有连上 OpenD 才会显形的问题，均已修复并补回归测试：

| # | 缺陷 | 症状 | 修复 |
| --- | --- | --- | --- |
| 1 | `get_option_quote()` 的入参是 `OptionStrategyLeg` 对象列表而非合约代码列表，且只返回**一条聚合行** | 取不到任何单合约报价，`OPTION_QUOTE_EMPTY` | 改用 `get_market_snapshot()` 分批取（字段取 `option_*` 前缀列），并按 `chunk_size=50` 分批以避开快照条数上限 |
| 2 | `OptionDataFilter.delta_min = 0.05` 对 PUT 不成立（PUT delta 为负） | 服务端把**所有 PUT 全过滤掉**，只回 CALL 阶梯；跨式/宽跨式/铁鹰/蝶式全部「无法拼出完整组合」 | 按 `--option-type` 镜像区间：`ALL → [-deltaMax, +deltaMax]`、`CALL → [+min, +max]`、`PUT → [-max, -min]` |
| 3 | 希腊值用 `targetDate` 到 `expiry` 的 `tau` 计算 | 目标日 = 到期日时 `tau = 0`，所有腿 delta/gamma/vega/theta 归零，卡片「净 delta」恒为 0 | 改为以观察日（`chain.tradeDate`）起算 `tau`；同时 `netDelta` 由「累加各腿 delta」改为「按 side × quantity × multiplier 的带符号求和」，短腿不再被当成多头 |

回归测试：`tests/python/test_fetch_option_chain_json.py`（缺陷 1、2，5 例）、`tests/option-facade.test.js`（缺陷 3，2 例）。

### 9.2 后续修复：跨式行权价错配与链文件按到期日分片

| # | 缺陷 | 症状 | 修复 |
| --- | --- | --- | --- |
| 4 | `buildStraddleCandidates` 取「最近 CALL」再取「离该 CALL 行权价最近的 PUT」 | PUT 阶梯稀疏时（PDD 12-31 有 87 无 91）两腿落到不同行权价，`91C + 87P` 仍被称为「跨式」并按跨式估值，p/b/f\* 全错 | `strikes.js` 新增 `nearestCommonStrike(pool, price)`：取 CALL/PUT **共同拥有**的行权价中离现价最近者；无共同行权价返回 `null`（模板落空，不错标为宽跨式） |
| 5 | `chains/<TICKER>/<date>.json` 一天只存一份 | 同一会话切换到期日抓取互相覆盖：抓完 12-31 再抓 1-15，12-31 的合约元数据消失，只剩 snapshot 里的 quotes | 改为 `chains/<TICKER>/<expiry>/<date>.json`，与 snapshots 同构；`writeOptionChain` 无 expiry 直接拒绝；`queryChain` 改为两段式（先列已采集到期日再选，再读该系列），契约与 quotes 永远同源 |

回归测试：`tests/option-domain.test.js`（缺陷 4，3 例）、`tests/option-store.test.js`（缺陷 5，8 例）。

旧格式扁平文件仍可读（只读兜底），但只能服务它自身记录的 `expiry`，不会把 A 系列的合约配给 B 系列的 quotes。

---

## 10. 决策点（已确认）

| # | 决策 | 结论 |
| --- | --- | --- |
| 1 | 估值时点：`targetDate` 平仓（按 BS 折剩余时间价值）还是持有到期内在价值 | **`targetDate` 平仓**（`expiryPolicy: nearest_after` 保证仍有时间价值） |
| 2 | 信心分语义：`P(达到目标价) = confidence/100` | **是（分位数映射）** |
| 3 | 波动率 `σ` 来源 | **ATM IV 0.7 + HV 0.3 混合** |
| 4 | 卖方策略 | **仅允许有界风险组合，禁裸卖** |
| 5 | 资金与张数 | **`capital` 可选，缺省 100000；同时给出 Kelly 比例与建议张数** |
| 6 | 期权历史日 K | **可选，缺失时降级为「当日快照 + 标的 HV」并警告** |
| 7 | 门面范围 | **工具 + CLI + Web JSON API + Markdown（不做新 UI 页面）** |
| 8 | 表结构 | **不新增任何表**：链/快照/运行记录落 `<workspace>/option/` 文件，合约日 K 复用 `fin_kline`（用户 m00125 确认） |
| 9 | 推荐策略族 | **七个平行策略族** + `classic` 编排器 + `all` 全族排名（用户 m00317 追加确认） |
| 10 | 本机 OpenD 期权权限 | **已确认具备**（用户 m00125），P5 降级条款仅作兜底 |
