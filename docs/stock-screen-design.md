# 条件选股（Stock Screen）设计方案

- 版本：v0.1（已确认，已实施）
- 日期：2026-12-16
- 目标仓库：`dsh-invest-assistant`（当前 0.9.x）
- 需求来源：用户 m00001 —— 在 `dsh-invest-assistant` 中增加「条件选股」能力，接口文档 <https://openapi.futunn.com/futu-api-doc/quote/get-stock-screen.html>（条件选股 V2，proto 3252，`OpenQuoteContext.get_stock_screen(StockScreenRequest)`）
- 状态：**已确认并按默认决策实施**（用户确认后完成全部四层实现、工具/CLI/Web 接线与测试）

## 变更记录

| 版本 | 变更 |
| --- | --- |
| v0.1 | 初稿（待确认）。 |
| v0.1 | 用户确认全部默认决策后完成实施：侧车/目录缓存、DSL 构建与规划器、结果归一化与 run 落盘、工具/CLI/Web 接线、Markdown 报告及测试。 |

---

## 1. 目标与范围

### 1.1 目标

新增「条件选股」能力：把用户在对话里的一句选股需求（如「港股、市值 ≥ 100 亿、PE(TTM) 10~50、最新价 ≥ 10、MACD 日线金叉、按市值降序」）翻译成富途条件选股 V2 的查询请求，经 OpenD 执行，返回结果并落盘可复现。

沿袭期权/回测的做法：

| 需求部件 | 职责 | 落位（RANK） |
| --- | --- | --- |
| OpenD 侧车取数 | 调用 `get_stock_screen`，组装 `StockScreenRequest`，分页 | `scripts/fetch_stock_screen_json.py` + `lib/infra/futu/stockScreen.js`（4） |
| 因子目录 | 列出 11 类因子/枚举名与数值，离线可查 | 侧车 `--list-catalog` + 工作区缓存，`lib/infra/futu/stockScreen.js`（4） |
| 选股领域 | 请求校验、value_type 归一化、市场前缀回拼、结果落盘（query/build/forceBuild） | `lib/domain/stockScreen/*`（3） |
| 业务接口 | 入参解析、结果信封、工具/路由描述 | `lib/application/stockScreen/*`（2） |
| 展示 | Markdown 报告、CLI、Web JSON | `lib/interaction/view/stockScreenMarkdown.js`、`api/webApi.js`、`api/cli.js`（1） |

### 1.2 本期范围

1. 一次条件选股查询：结构化 DSL → `StockScreenRequest` → OpenD → 结果。
2. DSL 支持文档列出的全部条件 builder（simpleField / plate / simple / cumulative / financial / indicatorPositional / indicatorPattern / featured / broker / klineShape / option）、全部取回 builder（basic / simple / cumulative / financial / indicator / featured / broker / option / klineShape）与排序（单字段 `set_sort` / 多字段 `add_sort`）。
3. 分页（`page_from` / `page_count`），工具层可控是否多页拉取。
4. 每次查询落盘一条 run 记录（请求 + 归一化结果），可查询历史。
5. 因子目录查询（离线，来自 futu SDK 枚举缓存）。
6. 门面：`invest_stock_screen*` 工具 + CLI + Web JSON API + Markdown。**不做** Web 新页面（除非确认项 Q2 要求）。

### 1.3 非目标

- 不下单、不建自选股、不做提醒。
- 不对选股结果做二次打分/排序（排序交给 OpenD 的 sort）。
- 不在本地用 SQLite 复刻筛选（条件筛选以 OpenD 为准，本地只存结果与请求）。
- 不做定时选股任务。
- 不新增运行时依赖、不改数据库 schema（沿用 `docs/option-recommendation-design.md` 的「不新增表」路线）。

---

## 2. 业务语义

### 2.1 对外输入（工具 `invest_stock_screen`）

| 参数 | 说明 | 必填 |
| --- | --- | --- |
| `market` | 市场：`HK` / `US` / `CN`（亦接受 `["HK","US"]` 数组） | 是（或给 `watchlist`/`index` 等可省，见 2.4） |
| `filters` | 条件数组（DSL，见 2.3），各条之间 AND | 否 |
| `retrieve` | 取回字段数组，如 `["basic.CODE","basic.NAME","simple.PRICE"]`；缺省按 `config.stockScreen.defaultRetrieve` | 否 |
| `sort` | 排序数组（可多条，按顺序生效），如 `[{"direction":"DESC","type":"simple","params":{"name":"MARKET_CAP"}}]` | 否 |
| `pageFrom` / `pageCount` | 分页（默认 0 / 配置 `pageSize`） | 否 |
| `allPages` | true 时自动翻页直到 `last_page` 或达到 `maxPages`/`maxRecords` | 否 |
| `category` | 业务标签（如「港股价值股」），便于历史筛选 | 否 |

别名：`market` 也可写成 `filters` 里的一条 `simpleField`（`{"kind":"simpleField","field":"MARKET","values":["HK"]}`），以兼容原厂接口口径；两种写法同时出现则合并去重。

### 2.2 输出（信封）

```json
{
  "ok": true,
  "runId": "ss_0123456789abcdef",
  "request": { "tips":"...规范化后的 StockScreenRequest 描述..." },
  "lastPage": false,
  "allCount": 128,
  "count": 50,
  "items": [
    {
      "stockId": 1001,
      "ticker": "00700",
      "market": "HK",
      "code": "HK.00700",
      "name": "腾讯控股",
      "values": {
        "simple.PRICE": { "type": "double", "value": 380.4, "raw": { "value_type": 4, "dval": 380.4 } }
      },
      "missing": ["financial.NET_PROFIT"]
    }
  ],
  "warnings": [],
  "markdown": "…"
}
```

- 单个取值同时给类型化值 `value` 与原始 `raw`，**不伪造 0**：`value_type` 存在但 `sval/ival/aval/dval` 缺失时 `value=null` 并记入 `missing`。
- `value_type` 映射：`1→string(sval)`、`2→int64(ival)`、`3→int64[](aval)`、`4→double(dval)`。
- 枚举值（`ival` 且带 `enum_type_name`）额外给 `enumName`（`enum_name`）。
- `code` 为纯代码（`NVDA`），`ticker` 按市场规范化（`00700` / `NVDA` / `600519`），`code` 为 `US.NVDA` 这类带前缀形式，供回灌其它行情接口。
- 单条 result 的 `property` 归一化成键：`{type}.{name}`（自定义如 `cumulative.PRICE_CHANGE_PCT`、`financial.NET_PROFIT`、`indicator.MA`、`broker.*` 等同理；`basic` 为 `basic.CODE` / `basic.NAME` / `basic.INDUSTRY`）。

### 2.3 条件 DSL（`filters` 数组）

每条是一个对象，`kind` 对应一个 builder 方法，其余字段透传。名称接受**字符串枚举名**（推荐，如 `"MARKET_CAP"`）或数字编码：

| `kind` | 对应 builder | 字段 |
| --- | --- | --- |
| `simpleField` | `add_simple_field` | `field`（`MARKET`/`EXCHANGE`/`INDEX_ID`/`USE_WATCHLIST`/`HAS_OPTION`…），`values`（数组，OR 关系） |
| `plate` | `add_plate` | `plateIds`（如 `["BK1001"]`），`parentPlateId` |
| `simple` | `add_simple_property` | `name`，`lower`/`upper` |
| `cumulative` | `add_cumulative_property` | `name`，`days`，`lower`/`upper` |
| `financial` | `add_financial_property` | `name`，`term`（`Q1`…`ANNUAL`/`LATEST`），`year`，`lower`/`upper` 等 |
| `indicatorPositional` | `add_indicator_positional` | `firstIndicatorName`，`periodType`，`position`（`OVER`/`BELOW`/`CROSS_UP`/`CROSS_DOWN`），`secondIndicator`，`value`，`firstIndicatorParams` |
| `indicatorPattern` | `add_indicator_pattern` | `name`（`MACD_GOLD_CROSS` 等），`periodType` |
| `featured` | `add_featured_property` | `name`，`intervals`，`valueSet`，`period`，`rangePeriod`，`firstCustomParam` |
| `broker` | `add_broker_holdings` | `name`，`days`，`param`，`intervals`（仅港股，且仅支持 6101/6103/6106/6107） |
| `klineShape` | `add_kline_shape` | `name`，`period`（必传，仅日K/1小时K），`valueSet` |
| `option` | `add_option` | `name`，`intervals`，`param`，`period` |

语义约定（与文档一致）：

1. **同一条件内多个值为 OR**（`add_simple_field` 的 `values`）；**不同条件之间为 AND**（多次 builder 调用各自追加一条条件）。
2. **数值一律传原始值，OpenD 自动做倍率换算**，本工具不再乘除。
3. **涨跌幅/比率类传小数**：`PRICE_CHANGE_PCT` -5%~5% 传 `lower: -0.05, upper: 0.05`；财务比率类同理。市值、价格等直接传原值（100 亿市值传 `10000000000`）。
4. 券商持股类：`6101/6106/6107` 按百分数传值（20% 传 20），`6103` 无倍率。
5. `SURPRISE_LATEST` 系列（200–204）实测 HK/US 返回数值但当前与 `ANNUAL` 相同，DSL 允许但不主动推荐（目录中标 `discouraged: true` 与原因）。
6. `ScrMarket` 的 MY/JP/SG 目前结果为空 —— 市场枚举允许这些值但工具描述里提示。
7. 排序 `set_sort` 与 `add_sort` 二选一：DSL 的 `sort` 数组长度 1 用 `set_sort`，多条用 `add_sort`（对应「`sortList` 非空时优先」）。
8. 仅在设置了 `market`（或结果可由市场过滤唯一确定）时回拼前缀；否则 `code` 置为 `null` 并给出 warning「未指定市场，无法确定行情前缀」。

### 2.4 市场、自选股与指数

- `market` 参数映射为 `simpleField MARKET`，接受常用别名 `HK`/`US`/`CN`（`CN` → `ScrMarket.CN`，A 股交易所细分由 `EXCHANGE` 条件自行添加）。
- 若要按自选股/指数筛选，直接把对应 `simpleField` 放进 `filters`；此时可省 `market`（工具会提示 `market` 缺失仅影响前缀回拼，不影响查询）。
- `plate` 条件单独使用不要求 `market`。

### 2.5 已知限制（来自官方文档实测）

- 财务类 Q2/Q3/Q4 在港股的某些因子可能只下发 `value_type` 而无值 → 输出 `null` + `missing`。
- `end_time` 字段当前 OpenD 暂未下发，`results[*]` 中通常不存在。
- 返回的 `code` 无市场前缀，需自行拼接（见 2.2）。
- 不声明 `retrieve` 时 OpenD 只返回 `stock_id`（此时按 stock_id 无法还原股票代码，工具会在无 `retrieve` 时强制补上 `basic.CODE`/`basic.NAME` 并在 warnings 中说明）。
- 券商持股、K 线形态等仅部分市场/周期可用，不做替用户放宽。

### 2.6 错误与失败语义

- OpenD 不可用/未连接/权限不足：显式失败，返回 `ok:false` + `error` + 提示 `invest_env_check`（沿用 `futuRequiredText`），**不静默降级、不返回空结果冒充成功**。
- 未知枚举名：拒绝并在错误里给出 `category + 相近候选`（前 N 个），提示先调 `invest_stock_screen_fields`。
- 非法条件：`lower > upper`、空的 `values`、`klineShape` 缺 `period`、`period` 非法、`broker` 用在非港股/不支持代码 → 执行前拦截并给出明确字段路径（如 `filters[2].period`）。
- 分页异常：`pageFrom` 越过 `all_count` 返回空 `items` 且 `lastPage: true`，不算错误。

---

## 3. 接口与执行流程

### 3.1 工具（`invest_*`，实现全在 application 层）

| 工具 | 作用 | 关键参数 |
| --- | --- | --- |
| `invest_stock_screen` | 执行条件选股（默认实时查 OpenD，并落盘 run） | `market`, `filters`, `retrieve`, `sort`, `pageFrom`, `pageCount`, `allPages`, `category`, `force` |
| `invest_stock_screen_fields` | 列因子目录（11 类枚举名/编码/含义/单位约定/市场或周期限制），离线可用，首次从侧车生成并缓存 | `category`（`simple`/`cumulative`/`financial`/…），`query`（关键词过滤）, `refresh` |
| `invest_stock_screen_runs` | 查历史选股：`runId` 取明细，或按 `category`/`market` 列最近若干条摘要 | `runId`, `limit` |

工具描述在 `lib/application/stockScreen/tools.js` 里由因子目录动态生成（与期权 `FAMILY_TEXT` 同一思路），避免描述与真实枚举漂移。工具参数 schema 由 `index.js` 的 `defineTool` 声明（纯 JSON 参数：`filters`/`sort` 用 object/array 类型或 JSON 字符串，最终以宿主工具 schema 支持为准）。

### 3.2 执行流程

```
args → domain.compileRequest(校验+规范化) →
  infra.fetchStockScreen({request, pageFrom, pageCount}) → python sidecar →
    futu OpenD get_stock_screen → (ret, data=(last_page, all_count, items))
→ domain.normalizeResult(items, {marketForPrefix}) →
  domain.persistRun(run)（workspace JSON） → application 信封 → interaction Markdown
```

- 侧车 `scripts/fetch_stock_screen_json.py` 沿用既有协议：参数为 JSON 文件/路径，结果写到 `--output`，最后一行输出 JSON 文件路径（见 `lib/infra/futu/client.js` 的 `runFutuScript`/`readScriptOutput`）。侧车只负责「组装 builder → 调 SDK → 原样吐出 items」，不做业务归一化与落盘（与 `fetch_option_chain_json.py` 同构）。
- 侧车接受 `--request <json>`（规范化后的 DSL），内部按 `kind` 调对应 `add_*` 方法，名称经 SDK 枚举表解析（字符串→IntEnum）；
- 侧车 `--list-catalog` 不需连 OpenD，仅 `import futu` 枚举 `stock_screen_const`，输出各枚举 `name/value/comment`（docstring/字段说明若可得）。
- 翻页：单页时由 JS 传 `page_from/page_count`；`allPages:true` 时 JS 循环调用直到 `last_page` 或上限（`maxPages`、`maxRecords`）。

### 3.3 CLI

| 命令 | 说明 |
| --- | --- |
| `stock-screen` | 同工具：`--market HK --filters '<json>' --retrieve '...' --sort '<json>' --page-from 0 --page-count 50 --all-pages` |
| `stock-screen-fields` | 因子目录查询 |
| `stock-screen-runs` | 历史查询 |

输出单个 JSON 到 stdout，退出码 0 成功 / 1 失败 / 2 无数据或参数错误（与现有 CLI 一致）。

### 3.4 Web JSON API（`api/webApi.js` 注册）

| 方法/路径 | 说明 |
| --- | --- |
| `GET /invest/api/stock-screen/run`（参数：`market`, `filters`(JSON), `retrieve`, `sort`(JSON), `pageFrom`, `pageCount`, `allPages`, `category`） | 执行选股，返回与工具同信封（含 `markdown`） |
| `GET /invest/api/stock-screen/fields`（`category`, `query`, `refresh`） | 因子目录 |
| `GET /invest/api/stock-screen/runs`（`runId` 或 `limit`） | 历史 |

只读 GET 与现有 `strategy/*`、`option/*` 一致（选股是查询动作，不写业务库）。响应统一 `json(body)`。

### 3.5 Markdown 报告（interaction 层渲染）

- 头部：条件摘要（市场/条件条数/排序/分页）、`allCount`、本次条数、runId、数据时间。
- 明细表：代码 / 交易所前缀代码 / 名称 / 取回字段若干列 / 缺失标记。
- `warnings`（如未指定 market 无法回拼前缀、`SURPRISE_LATEST` 慎用提示）。
- 无结果：明确说「筛选条件下 0 条」而不是空白。

---

## 4. 四层落位与文件清单（最小改动）

```
lib/
├── infra/futu/stockScreen.js          # L4：侧车调用、request 参数构造（kind→CLI 参数）、catalog 缓存读写、normalize 前处理
├── infra/base/util.js                 # L4：pathsFor 增加 stockScreen/stockScreenRuns/stockScreenCatalog（+ allowed prefixes）
├── infra/base/config.js               # L4：DEFAULTS.stockScreen + loadConfig 读取 config/stockScreen/stock-screen.json + configSource.stockScreen
├── domain/stockScreen/
│   ├── normalize.js                   # L3：value_type 解码、property 键、missing 记录、market→前缀拼接
│   ├── validate.js                    # L3：DSL 结构校验、枚举名解析（依赖 catalog）、lower/upper/period/broker 规则
│   └── service.js                     # L3：queryStockScreen / buildStockScreen / forceBuildStockScreen（生命周期三态）+ run 落盘与读取
├── application/stockScreen/
│   ├── routes.js                      # L2：入参解析、信封、warnings、run 复用/查询
│   └── tools.js                       # L2：STOCK_SCREEN_TOOL_SPECS（3 个工具）
├── interaction/view/stockScreenMarkdown.js  # L1：Markdown 渲染
├── interaction/api/webApi.js          # L1：3 条 GET 路由
└── interaction/api/cli.js             # L1：3 个 CLI 命令
scripts/fetch_stock_screen_json.py     # Python 侧车（打包进 scripts/）
config/stockScreen/stock-screen.json               # 只读默认配置
index.js                               # Config.stockScreen + 工具注册 + import
README.md / skills/invest-assistant/SKILL.md  # 同步工具表与工作流
tests/stock-screen-domain.test.js
tests/stock-screen-facade.test.js
tests/python/test_fetch_stock_screen_json.py
tests/architecture-layers.test.js      # DOMAIN_ROLES 增加 stockScreen
tests/web-api.test.js                  # 路由清单新增 3 条
```

依赖方向：`interaction → application → domain → infra`，全部向下，不破 `tests/architecture-layers.test.js`。

## 5. 数据模型（不新增数据库表）

沿用期权路线：**不新增 SQLite 表**，结果落工作区 JSON 文件。

```
<workspace>/
└── stock-screen/
    ├── catalog.json                  # 因子目录缓存（含 futu SDK 版本、生成时间）
    └── runs/<runId>.json             # 每次选股：request（规范化）+ items（归一化）+ warnings + createdAt
```

- `pathsFor()` 新增：`stockScreen`、`stockScreenRuns`、`stockScreenCatalog`。
- 文件用 `writeJsonAtomic` 原子写；`keepRuns` 超过上限时按 mtime 清理最旧（参考 option runs）。
- `runId`：`ss_<16 hex>`，由「请求指纹 + 时间戳」生成；同请求不自动复用（选股是时点结果，与回测语义不同），但带 `cached` 字段留扩展余地。
- `catalog.json`：`{ sdkVersion, generatedAt, categories: { simple: [{name, value, ...}], ... } }`。

## 6. 配置（`config/stockScreen/stock-screen.json` + `DEFAULTS.stockScreen`）

```json
{
  "query": {
    "defaultMarket": ["HK"],
    "pageSize": 50,
    "maxPages": 10,
    "maxRecords": 1000,
    "timeoutMs": 120000,
    "keepRuns": 50
  },
  "catalog": {
    "cacheDays": 7,
    "remoteRefresh": false
  },
  "output": {
    "markdownRows": 100,
    "defaultRetrieve": ["basic.CODE", "basic.NAME", "simple.MARKET_CAP", "simple.PE_TTM", "financial.ROE"]
  }
}
```

- 三层覆盖：bundle `config/stockScreen/stock-screen.json` < `<workspace>/config/stockScreen/stock-screen.json` < 工具参数；结果带 `configSource.stockScreen`。
- 禁止在 JS 硬编码重试/超时/分页上限与默认取回字段——全部进配置。
- `defaultMarket` 缺省 `["HK"]`，用户未给 `market` 时使用并给 warning。
- 文档未覆盖、但实现必须落值的项：`pageSize` 默认 50（文档默认 200，过大输出会撑爆模型上下文，取小值且可调）。

## 7. 测试计划（只跑相关用例）

| 测试 | 覆盖 |
| --- | --- |
| `tests/stock-screen-domain.test.js` | `normalize`：四种 value_type 解码、无值→`null`+`missing`、枚举 `enum_name`、property 键生成、market→前缀拼接（HK/US/CN、未知 market 为 `null`+warning）；`validate`：未知枚举名报错含候选、`lower>upper`、`klineShape` 缺 `period`、`broker` 非港股拦截、`market` 合并；`service`：mock infra 下 run 落盘/读取/清理上限 |
| `tests/stock-screen-facade.test.js` | 3 个工具描述与参数名、信封形状（`ok/lastPage/allCount/items/markdown`）、OpenD 不可用时的错误信封、`runs` 列表与按 runId 取明细、CLI 命令名与工具一致 |
| `tests/python/test_fetch_stock_screen_json.py` | 假 `StockScreenRequest` 断言每种 `kind` 调到正确的 `add_*` 方法并传正确枚举/参数；排序单/多字段；`value_type` 透传；分页参数；`--list-catalog` 输出形状；失败时错误码 |
| `tests/architecture-layers.test.js` | `DOMAIN_ROLES` 新增 `stockScreen`（query/build/forceBuild 三态）并识别为新 domain 目录（不列入 LIFECYCLE_DOMAINS 若视为无本地数据集？→ 预计加入，详见决策 Q4） |
| `tests/web-api.test.js` | 路由注册清单新增 3 条 `/invest/api/stock-screen/*` |

真实 OpenD 冒烟不作为 CI 必跑项；实施阶段做一次本机手测（条件：本机 OpenD 已开）。当前探测：OpenD 11111 端口不可用，futu SDK 10.12.7208 已装且 `get_stock_screen` 与全部枚举在列。

## 8. 实施阶段

| Phase | 内容 | 交付 |
| --- | --- | --- |
| P0 | `config/stockScreen/stock-screen.json` + `DEFAULTS.stockScreen` + `pathsFor()` 目录字段 | 配置与目录就绪 |
| P1 | `scripts/fetch_stock_screen_json.py`（`--request` / `--list-catalog` + 分页）+ `lib/infra/futu/stockScreen.js`（含 catalog 缓存） | 可调 OpenD 取数、可列枚举 |
| P2 | `lib/domain/stockScreen/{normalize,validate,service}.js` + domain 单测 | 校验/归一化/落盘可独立测试 |
| P3 | `lib/application/stockScreen/{routes,tools}.js` + Markdown + CLI + Web 路由 + `index.js` 注册 | 工具/CLI/API 可用 |
| P4 | 架构测试/路由测试/CLI 测试 + README、SKILL 工具表与工作流 | 回归与文档同步 |
| P5 | 本机 OpenD 冒烟（含 `allPages`、各 kind 各一条真实查询） | 端到端验证（需 OpenD 在线） |

## 9. 待确认决策点

| # | 决策 | 默认建议 | 备选 |
| --- | --- | --- | --- |
| Q1 | 条件如何表达 | **结构化 DSL（JSON filters 数组）+ LLM 负责把中文翻成 DSL**（工具描述附常用因子名，不联网也能选条件；可复现、可校验） | 自然语言直接入参、由插件内 LLM 解析 |
| Q2 | 门面范围 | **工具 + CLI + Web JSON + Markdown，不做新的 Web 页面/tab**（沿袭期权路线） | 增加「条件选股」Web tab 表单（工作量大） |
| Q3 | 结果复用 | **每次实时查 OpenD 并落 run（不按请求复用）** | 同请求 + 当日快照复用（像期权链） |
| Q4 | 默认市场 | **`defaultMarket: ["HK"]`，未指定时自动补并 warning** | 必填、不给默认 |
| Q5 | 因子目录 | **侧车动态枚举 SDK 并缓存到工作区（`cacheDays`）**，避免在仓库里维护静态枚举副本 | 打包一份静态 `config/stock-screen-factors.json`（离线零依赖，但 SDK 升级需手工更新） |
| Q6 | 分页 | **默认单页 `pageSize: 50`，`allPages:true` 才翻页；上限 `maxPages/maxRecords`** | 默认拉全量 |
| Q7 | 历史 run 落盘目录 | **`<workspace>/stock-screen/runs/`（JSON）**，不新增 DB 表 | 写入 `fin_screen` SQLite 表 |

> 以上 7 项选择确认后（或直接接受默认建议），即可从 P0 开始实施。
