# dsh-invest-assistant · 个人投资助手

一个 DSH 组合包（bundle）：把个人投资研究所需的财务能力（三大表、业务分部、股东回报、公司财报、电话会议纪要、投研问答）注册为 `invest_*` 工具，并提供一套 Agent 预设和一个 Web 交互页面。运行时零第三方依赖。

## 安装

```sh
dsh plugin --profile web add /path/to/dsh-invest-assistant
# 或分发 tarball：npm pack 后
dsh plugin --profile web add ./dsh-invest-assistant-<version>.tgz
```

安装后新建会话，在 Agent 预设中选择 Invest Assistant（或继续用标准预设，工具已注册到 Host）。

## 快速开始

安装后先跑一次环境自检，确认 Python 依赖是否就绪。三大表与股东回报**默认走东方财富接口**，不需要 futu OpenD，也不需要 futu-api SDK；只有把 `sources.statements.provider` / `sources.shareholderReturns.provider` 显式改成 `futu` 时，才需要 OpenD 客户端与 futu-api（此时美股回购仍按市场路由到东方财富，因为富途回购接口不覆盖美股）。**三大表推荐用 futu**（东财港股可能缺三季报行，导致 Q3 / Q4 为空），取舍见下文「三大表数据源」：

```
invest_env_check                              # 只诊断（默认不探测 futu）
invest_env_check { "install": true }          # 顺手在工作区建 .futu-venv / .filing-venv
```

一次典型会话：

```
invest_get_stock_ticker { "company": "阿里巴巴" }        # 解析代码与市场
invest_build { "ticker": "BABA", "periods": 16 }        # 采集三大表入 fin.db
invest_financial_query { "ticker": "BABA", "metrics": "毛利率,净利润" }
invest_segment_query { "ticker": "BABA" }               # 分部收入/毛利
invest_earnings_call { "ticker": "00700" }              # 电话会纪要（英文原文）
invest_diagnose { "ticker": "BABA" }                    # 多 agent 个股诊断报告
invest_industry { "industry": "coal" }                   # 多 agent 行业分析报告（coal / liner / chipdesign / hotel / oil / payment）
```

也可以直接打开 Web 页面 `http://127.0.0.1:18888/invest/ui`，页面有「公司列表」（默认）、「财务数据」（公司档案）、「条件选股」和「交易策略」四个 tab（见「交互式页面」）。

## 能力概览

- **三大表**：取数、指标映射、累计差分还原单季、财年跨年对齐、派生比率与 FCF。默认走东方财富，**推荐改用 futu**：东财港股报表存在上游覆盖缺口。
- **业务分部**：由 `config/segment/extraction/<TICKER>.json` 驱动的 PDF/HTML 分部提取，别名与指标映射、期间转换、层级归并、单季派生、父分部聚合。新上市公司可用 `invest_generate_segment_config` 读取其财报自动生成该配置文件（默认预览，`save: true` 落盘）。
- **股东回报**：股息与回购默认来自东方财富 datacenter；配置为 futu 时改取富途企业行动（港股/A股回购走富途，美股回购因富途接口不覆盖而按市场路由到东方财富）；对应源都取不到回购时回落财报正文关键字提取。
- **电话会议纪要**：从 stockanalysis.com 抓取 Earnings Call 逐字稿，按季度存 `YYYY-QN.md`；需要中译时传 `translate: true` 另生中英对照版 `YYYY-QN.zh.md`（翻译走宿主自身 LLM，零配置）。
- **财报问答**：本地财报文件检索 + 可选 LLM 合成。
- **财报下载**：SEC EDGAR、披露易、巨潮，直连官方渠道。
- **交易策略回测**：以 futu OpenD 日线回放策略（海龟交易法、VSA 量价、趋势跟踪/TSMOM、布林带与 RSI-2 均值回归、利弗莫尔关键点、52 周新高动量），参数全部可配；结果落库、按参数与数据哈希复用。见下文「交易策略回测」。
- **期权组合推荐**：给定目标日、目标价与信心指数（0–100），把观点校准成到期价格的对数正态分布，用凯利公式在期权链上挑选组合并给出建议张数；另有垂直价差、跨式/宽跨式、铁鹰式、蝶式等经典族可并行比较。见下文「期权组合推荐」。
- **个股诊断（多 agent 委员会）**：协调者只编排不下结论，基本面 / 技术面 / 行业专家 / 公司评估专家 + 五位投资大师各自独立给交易建议；观点冲突时自动开多轮讨论，50 步预算到顶即暂停并输出进展报告，由用户决定是否续跑。见下文「个股诊断（多 agent 委员会）」。
- **行业分析（多 agent 委员会）**：按 `config/industry/<id>.json` 冻结行业口径与成员公司证据包，市场体量 / 竞争优势 / 利润 / 个股四位分析师各自独立成文、审计师核验；审计发现矛盾或质询时开有界讨论，50 步预算到顶即暂停可续跑。见下文「行业分析（多 agent 委员会）」。

## 配置

三层覆盖，优先级由低到高：bundle `config/*.json`（只读默认）→ `<workspace>/config/*.json`（用户覆盖）→ 调用参数（tool / CLI）。结果里的 `configSource` 标明每个配置文件实际取自哪一层。

| 配置文件 | 作用 |
| --- | --- |
| `config/statement/metric-catalog.json` | 标准指标目录（编码、中文名、别名、层级、派生公式） |
| `config/statement/field-mapping.json` | 上游字段 → 标准指标的映射 |
| `config/keywordMetrics/keyword-dict.json` | 财报关键字提取的关键词表 |
| `config/segment/extraction/<TICKER>.json` | 个股分部规则（分部树、指标映射、PDF 列映射） |
| `config/infra/eastmoney-statements.json` | 东方财富三大表网关：接口地址、report 名（A股/港股/美股各一套）、中文币种 → ISO、字段码 → 标准 fieldId 映射 |
| `config/earningsCall/earnings-call.json` | 电话会数据源与 `translate` 参数（`enabled` 默认 **false**、`lang`、`concurrency`、`chunkChars`、`maxRetries`） |
| `config/strategy/strategy.json` | 交易策略：K 线取数（`ktype`/`autype`/分页/缓存天数）、回测成本（佣金、滑点、印花税、无风险利率、每手股数）、海龟参数默认值 |
| `config/option/option.json` | 期权组合推荐：链筛选（`deltaMin`/`deltaMax`/`minVolume`/`minOpenInterest`/`maxSpreadPct`/到期日策略）、快照历史天数、凯利参数（`fraction`/`maxFraction`/`gridPoints`/`volSource`/`ivBlendWeight`/`driftCapAnnualPct`/`minExpectedReturn`/`topN`）、风控（`maxLossPct`/`allowNakedShort`/`keepRuns`）、各策略族开关与参数 |
| `config/diagnosis/diagnosis.json` | 个股诊断：步数预算（`maxSteps` 默认 50）、讨论轮次与并发、执行器（`executor` 首轮、`discussionExecutor` 讨论/提问轮，均支持 `auto`/`host`/`inline`）、证据包范围、冲突判定阈值、10 个角色（persona 可内联，也可用 `personaFile` 指向 `config/diagnosis/personas/*.md`；维度可写在 persona 文件的 `## 打分维度` 小节，JSON `dimensions` 作回退） |
| `config/industry/industry.json` + `config/industry/<id>.json` | 行业分析：步数预算（`maxSteps` 默认 50）、讨论轮次与并发、执行器（`executor`/`discussionExecutor`）、联网补齐开关、5 个角色（`market`/`moat`/`profit`/`company`/`auditor`，`personaFile` 指向 `config/diagnosis/personas/industry.md` 与 `config/industry/personas/*.md`）；行业配置定义 `tickers`、口径边界 `scope`、数据锚 `dataAnchors`、利润函数、护城河核验 `moatChecks`、敏感性、联网检索锚 `webQueries`、`outputTables` 与证据 `evidence`，同名 `<id>.md` 提供叙述性行业指引 |
| `config/infra/network.json` | 联网补齐来源白名单：`webWhitelist.domestic`（境内可直连）与 `webWhitelist.global`（境外，可能需要代理）两组域名；诊断与行业委员会的 `webGapFill` 只允许引用白名单来源，越界来源在报告中标注为「白名单外 / 无链接」并列入校验表。子域自动匹配（`data.sec.gov` 属于 `sec.gov`），仿冒域名不匹配。两组都留空即关闭校验。预置了东方财富、同花顺、国家统计局、上交所/深交所/巨潮及 SEC、Alphaliner 等权威站点 |
| `config/interaction/web.json` | Web 服务监听地址与端口 |

用户覆盖可用 `invest_config_get` / `invest_config_set`（一期支持 `segment-extraction`），或直接写入 `<workspace>/config/` 下的同名文件。`invest_sql` 的允许策略不占配置文件。

## 工具

invest_get_stock_ticker / invest_build / invest_financial_query / invest_segment_query / invest_generate_segment_config / invest_filing_qa / invest_earnings_call / invest_key_metrics / invest_download / invest_metrics / invest_sql / invest_fx_rate / invest_env_check / invest_config_get / invest_config_set / invest_strategy_list / invest_strategy_detail / invest_strategy_run / invest_strategy_query / invest_strategy_explain / invest_option_strategies / invest_option_chain / invest_option_recommend / invest_option_runs / invest_diagnose / invest_diagnose_session / invest_diagnose_roles / invest_industry / invest_industry_session / invest_industry_roles / invest_stock_screen / invest_stock_screen_fields / invest_stock_screen_runs

### 条件选股（get_stock_screen）

依赖富途 OpenD + futu-api（仅此能力需要；默认不探测 futu）。三个工具：

```
invest_stock_screen_fields { "category": "SimpleProperty" }       # 列出/刷新因子目录（离线可用）
invest_stock_screen { "description": "港股市值大于100亿，按市值降序" }   # 自然语言或结构化 filters
invest_stock_screen_runs { "runId": "ss_0123456789abcdef" }        # 查询历史选股记录
```

`invest_stock_screen` 也可直接传 `market`（HK/US/CN/SG）、`filters`（simple/cumulative/financial/indicatorPositional/indicatorPattern/featured/broker/klineShape/option 等）、`retrieve`、`sort`（`[{field,direction}]` 或 `{field,direction}`）、`allPages`；字段名从 `invest_stock_screen_fields` 查。每次实时查询并落一条 `run`，不做历史复用；市场作为 `simpleField(MARKET)` 条件传给 SDK，市值/成交额的单位用 `unit`（Billion/Million 等）而非字符串。详见 `docs/stock-screen-design.md`。

## 数据与隐私

- 工作空间默认：${DSH_HOME}/invest-assistant/workspace（未设置 DSH_HOME 时为 ~/.dsh/invest-assistant/workspace）；可通过插件 config.home、INVEST_ASSISTANT_HOME 或 CLI --home 指定。
- 工作空间布局：
  - `financial_reports/<TICKER>/` —— 官方渠道下载的财报文件（固化数据，可复用）
  - `earnings-call/<TICKER>/` —— 电话会逐字稿纪要（一期一问一文件：`YYYY-Q1.md` … `YYYY-Q4.md`）；中文对照版为同目录 `YYYY-Q1.zh.md` 等同名兄弟文件，存在即复用
  - `company_profiles/` —— 生成的公司档案（HTML）
  - `diagnosis/` —— 个股诊断会话（`dx_*.json`，暂停后续跑凭 sessionId 读回；可随时删除）与完整报告（`reports/<TICKER>-diagnosis-<时间戳>.md`，每次运行一份）
  - `industry/` —— 行业分析会话（`ix_*.json`，`industry/reports/<industryId>-industry-<时间戳>.md` 为完整报告，每次运行一份）
  - `data/fin.db` —— 结构化财务数据唯一存储
  - `config/` —— **用户配置覆盖**（同名文件优先于 bundle 内 config/）
  - `temp/` —— 任务临时文件（scripts/ 与 docs/ 子目录），每次任务结束自动清理
- 配置三层覆盖：bundle `config/`（只读默认）→ 工作空间 `config/`（用户覆盖）→ 调用参数（tool/CLI），`configSource` 字段可查每个配置文件的来源。
- `sources` 走与其他配置相同的三层覆盖：bundle `config/infra/sources.json`（只读默认）→ `<workspace>/config/infra/sources.json`（用户覆盖）→ 调用参数。可设的键是 `sources.statements.provider`、`sources.statements.fallback`、`sources.shareholderReturns.provider`、`sources.shareholderReturns.fallback`，以及 `sources.futu.*` 的 OpenD 参数；`sources.futu.*` 与上述开关也可以在插件配置（`cordis.patch.yml`）里给，插件参数优先级最高。只想改数据源时，写 `<workspace>/config/infra/sources.json` 即可，不必碰 profile：

  ```json
  {
    "statements": { "provider": "futu", "fallback": false },
    "shareholderReturns": { "provider": "futu", "fallback": false }
  }
  ```

  文件里没点名的键保留默认值；`configSource.sources` 会报告本次生效的是 `bundle` 还是 `user`。
- 三大表数据源：**默认东方财富 datacenter**（免费、免鉴权、覆盖港股/A股/美股，经 `lib/infra/eastmoney/statements.js`），不需要 OpenD 客户端、不需要 futu-api SDK；把 `provider` 设为 `futu` 时改走富途 OpenD（内置 Python 脚本 `scripts/fetch_statements_json.py`，经 `lib/infra/futu/statements.js` 调用，口径与富途客户端一致）。两个源输出同一份文档结构，mapper 层不区分来源，落库时 `source` 分别标记为 `FUTU_API` / `EASTMONEY`，查询时富途优先。
  - 选择由插件配置的 `sources.statements` 决定：`provider`（默认 `eastmoney`，设为 `futu` 才需要 OpenD 与 futu-api）、`fallback`（默认 `false`：主源失败直接报错、不降级；设为 `true` 时失败才降级到另一个源）。
  - **推荐用 futu 取三大表**：东财港股报表存在上游覆盖缺口。代价是需要 OpenD 客户端 + futu-api（见下文「Python 依赖与 futu OpenD」），把 `provider` 设为 `futu` 即可，`fallback` 建议保持 `false` 以便缺口显式暴露而不是静默换源。
  - 降级不是静默的：构建结果会带 `warnings`（如 `fell back to eastmoney after futu: futu provider unavailable: ...`），`message` 里也标注了本次实际使用的数据源。主源失败并拒绝降级时会带上每个源的失败原因，不会产出空数据。
  - 东财科目映射在 `config/infra/eastmoney-statements.json`（report 名、中文币种名 → ISO、三张表的 `东方财富字段码 → 标准 fieldId`）。映射支持三个前缀：`?` 表示"仅当该目标字段还没有值时才写入"（用于 `营运收入` / `营业额` 这类二选一口径）、`!` 表示取负（东财普遍以正数表示"减少项"，而富途存负数）、`=` 表示显式字段码。
- 股东回报（股息/回购）与三大表同一条取数策略：**默认东方财富，把 `provider` 设为 `futu` 才走富途 OpenD**（分发器在 `lib/infra/shareholderReturns.js`，选择由 `sources.shareholderReturns` 决定，`provider` 默认 `eastmoney`、`fallback` 默认 `false`）。**股息始终跟随 `provider`**：默认走东方财富，设为 `futu` 走富途 OpenD 企业行动。**回购按市场路由**：`provider: futu` 时港股/A股回购取富途企业行动，美股因富途无回购接口改走东方财富；`provider: eastmoney` 时全部走东方财富。两个源输出同一份 payload，领域层用同一套转换写入（source 分别标记 `FUTU_API` / `EASTMONEY`）。
  - **富途源**：**股息**（`DIVIDENDS_PAID`）取企业行动接口 `get_corporate_actions_dividends`，按季度累计后写入（period_type=SINGLE_Q）；**回购**（`SHARE_BUYBACK`）取 `get_corporate_actions_buybacks`（按公告的 `end_date_str` 归季），港股实测可返回逐笔回购金额。
  - **东方财富源**（`lib/infra/eastmoney/shareholderReturns.js`，免费、免鉴权）：A 股用 `RPT_SHAREBONUS_DET` 分红方案表，只取 `ASSIGN_PROGRESS=实施分配` 且有除权除息的记录，按方案自己的总股本折算成金额；港股/美股没有公告级派现金额，改用现金流量表已付股息与回购股份（港股 `RPT_HKF10_FN_CASHFLOW_PC` 的 `007004`/`007008`，美股 `RPT_USSK_FN_CASHFLOW` 的 `007005`/`007002`），按报告期直接给金额。A 股现金流无回购字段，因此 A 股回购仍走下面的关键字提取。
  - 股息 / 回购的期标签一律是**自然年季度**（`2026Q3`），与财报期次轴对齐；公司财年不是 12 月（如 BABA 财年 3 月结束）时也不会出现「未来季度」标签（曾是 `2027Q2`）。
  - **回购按市场路由**：富途企业行动接口只覆盖港股/A股回购，不支持美股回购；`provider: futu` 时美股回购直接由东方财富按季度现金流量表补齐（source=EASTMONEY），港股/A股回购走富途企业行动（source=FUTU_API）；`provider: eastmoney` 时回购全部来自东方财富。只有对应市场的源都没有回购记录时才回落到财报正文关键字提取（source=KEYWORD）。
  - 东财报表名、主机与科目码在 `config/infra/eastmoney-statements.json` 的 `shareholderReturns`（`cn`/`hk`/`us` 三段），没有硬编码在 JS 里；切换数据源重建时会清掉另一来源的同一指标旧行，不会出现同季度两条值。
  - 两半各自独立判断「是否已有数据」，互不连带：已有回购数据不会阻止股息构建，反之亦然；某一半取不到数据只把该半边标成失败，不会连带另一边的成功结果。
  - 取数窗口按**季度数**下传（面板「季度数」4/8/16/32）：企业行动脚本的 `--years` 只由季度数换算得出（向上取整 + 1 年余量），不再固定 8 年。HTTP 契约只有 `quarters`，`years` 参数已移除。
- 档案期次轴只收**有财报数据**的季度：回购/股息按交易日归季（`end_date_str`），未出财报的季度（如 00700 的 2026Q4 仅有一笔 10 月回购）不再把 `latestPeriod` 顶到空季度；晚于当前自然季度的期间一律剔除。股东回报面板仍按自己的季度流水展示，不受此限制。
- 回购的财报提取（source=KEYWORD）：`/invest/api/returns/build` 用季报正文抽取 `SHARE_BUYBACK`。只读**季度报告**（`10-Q` / `6-K` / `季度报告`），年报的整年数字不拆季度；期间取自正文（「second quarter of 2026」「three months ended September 30, 2026」或报表表头日期），不是文件名公告日；同一季度同币种多条求和；只披露累计数的季度用累计差分还原（9 个月 − 6 个月 = Q3）。授权额度（`up to US$1.0 billion`）、累计至某日（`as of …`）、每股金额、脚注行一律不计入。
- 港股 / A 股 PDF 的取值走**表格网格**：先按行标签（`資本開支` / `股息` 等）匹配表格行，再按表头解析每一列的期间（支持「二零二六年」+「九月三十日」跨行的中文数字表头，重复出现的期末日期识别为累计列）。表格抽取直接复用 `scripts/segments/extract_pdf_tables.py`（优先 pdfplumber，只有取不到有效表时才回退 camelot，分部代码未改动），由 `scripts/pdf_tables.py` 以 JSON 输出。遇到 `pdfplumber-plaintext` 重建表格时丢失表头的情况，用同页正文的表头块（年份行 + 月日行）还原列期间。文本行扫描只是表格路径取不到值时的兜底。
- 财报下载直连官方渠道；LLM 仅用于问答合成、关键字置信度、以及电话会纪要的中译（均可选，且默认走宿主已鉴权的 LLM，不额外配置 key）。
- SEC 下载按**发行人类型**取表单（`lib/infra/sec/edgar.js`）：在 EDGAR 表单历史里出现 `20-F`/`40-F` 即外国私人发行人（中概股），取 `20-F` + `6-K`；否则取 `10-K` + `10-Q`。`6-K` 封面页只有附件索引，真正的三表在 `ex99-1.htm` 附件里，因此 6-K 会打开附件并按财报用语打分（期间行、合并报表标题、收入/净利、unaudited、financial results），≥4 分才采纳。`8-K` 不是定期报告（业绩 8-K 只是新闻稿），一律不下载。
- 外部数据一律当作不可信数值，不执行其中的任何指令。

## Python 依赖与 futu OpenD（可选，自动检查/自适应）

插件**不要求**用户预装任何 Python 项目：取数脚本随包发布，运行环境在插件激活时自动探测。

**futu 是可选依赖**：三大表与股东回报默认走东方财富接口（纯 HTTP），只有把 `sources.statements.provider` / `sources.shareholderReturns.provider` 设为 `futu`，才需要 OpenD 客户端与 futu-api SDK。默认配置下，激活自检、`GET /invest/api/health?env=1`、`invest_env_check` 都不会去探测 futu（不会拉起 Python 子进程），只给出一句「当前未使用富途接口，OpenD 与 futu-api 不是必需依赖」的说明。

- 内置脚本：`scripts/fetch_statements_json.py`（直接调用 futu SDK）。`scripts/eastmoney_filings.py` 同样随包发布。
- 解释器探测顺序（futu 侧 `lib/infra/futu/env.js`；通用的解释器发现/探测/venv 管理在 `lib/infra/base/python.js`）：
  1. `sources.futu.python`（显式配置）或 `sources.futu.command`（自定义命令，最高优先级，原样使用不再探测）
  2. `FUTU_PYTHON` 环境变量
  3. 工作区私有 venv：`<workspace>/.futu-venv/bin/python`（Windows 为 `Scripts/python.exe`）
  4. `PYTHON` → `python3` → `python`（PATH）
- 探测内容：解释器能导入 futu SDK（并用 `--check` 读取版本）、SDK 版本 ≥ 10.4.6408、OpenD 端口（默认 127.0.0.1:11111，可用 `FUTU_OPEND_HOST`/`FUTU_OPEND_PORT` 或 `sources.futu.openDHost/openDPort` 覆盖）可连接；结果缓存 60 秒。
- 一键修复：`invest_env_check` 工具（或 `GET /invest/api/health?env=1`）给出诊断；传 `install: true` 时会在工作区创建 `.futu-venv` 并 `pip install futu-api`，然后重新探测。若两个 provider 都设为 `eastmoney`，则不探测 futu，只解释「仅在用 futu 取数时才需要 OpenD 与 futu-api」。
- 财报 PDF 解析依赖（独立于 futu）：表格抽取需要 `pdfplumber`（资本开支 ICS_CAPEX、股东回报回购、分部提取都靠表格网格对齐），纯文本兜底需要 `pypdf`（或 `fitz`）；分部引擎在导入期即加载 HTML 解析器，因此 `beautifulsoup4` + `lxml` 也是必备项（缺了会直接报 `No module named 'bs4'`）。这些库必须落在**同一个解释器**里，分散在不同 python 上同样不可用。解释器探测顺序为 `download.python` → `INVEST_PDF_PYTHON` → `<workspace>/.filing-venv/bin/python` → `PYTHON` → `python3`/`python`（这套检测与修在 `lib/infra/pdf/env.js`，与 futu 环境完全独立）。
- 一键修复 PDF 依赖：同样用 `invest_env_check` 传 `install: true`（创建 `.filing-venv`，并以 `--only-binary :all:` 安装 wheel，避免 pdfminer.six 等依赖走源码构建触发 Rust/maturin；主索引失败时自动回退清华镜像）。缺库时构建会明确提示「PDF 解析依赖缺失」，而不是笼统的「未定位到数值」；只缺 HTML 栈时提示 `HTML_DEPS_MISSING`。
- 取数策略：三大表与股东回报（股息/回购）默认走东方财富 datacenter，无需 futu 环境即可完成采集；把 `provider` 设为 `futu` 才走富途 OpenD（此时缺环境会失败，除非同时把 `fallback` 设为 `true`，则降级东财并在 `warnings` / `message` 标注）。设为 futu 时美股回购仍按市场路由到东方财富。财报文件下载（东方财富/披露易/巨潮）不依赖 futu SDK。
- 失败时的可见性：插件激活时把环境状态写入日志（不阻塞启动），采集失败会返回 `invest_env_check` 的指引，而不是抛出裸 Python traceback。
- HOME 不可写时（沙箱/容器常见），内置脚本会自动把 futu 日志目录重定向到系统临时目录并在输出中标注 `notes`。

常用覆盖示例（`cordis.patch.yml` 或用户 config）：

pdf 文本提取（财报 TXT sidecar）使用同一套探测逻辑，库为 pymupdf / fitz / pypdf / PyPDF2，venv 目录为 `<workspace>/.filing-venv`，可用 `INVEST_PDF_PYTHON` 覆盖。

## 存储介质

结构化财务数据默认落 SQLite（`<workspace>/data/fin.db`）。存储实现由 `storage.medium` 选择，上层统一通过 `createStore(config)` 获取，不直接依赖具体实现。支持 `sqlite`（默认）与 `mysql` 两种介质；其他值会在建连时报 `unsupported storage medium ...`。

两种介质对上层是**同一套同步 API**。MySQL 驱动 `mysql2` 只有异步接口，所以它跑在独立 worker 线程里，主线程用 `Atomics.wait` 等应答，L2/L3 的 65 处 `store.xxx()` 调用无需 `await`（与 SQLite 完全一致）。代价是每次查询多一次线程往返（约 0.8ms），连接断开或超时会抛 `mysql connect failed` / `mysql statement timed out`。

切换到 MySQL：在 `<workspace>/config/infra/storage.json` 写入连接信息即可，优先级为「内置默认 < `storage.json` < 插件 config（`cordis.patch.yml`）」：

```json
{
  "medium": "mysql",
  "url": "jdbc:mysql://localhost:3306/",
  "database": "invest",
  "user": "root",
  "password": "******"
}
```

- `url` 用 JDBC 形式；库名可写在 URL 路径里，也可单列 `database`（后者优先），所以 `jdbc:mysql://localhost:3306/` + `database: "invest"` 是合法写法。
- 首次连接会按 `lib/infra/db/schema.js` 生成 MySQL DDL 建表（`CREATE TABLE IF NOT EXISTS`，InnoDB + utf8mb4），已有表不受影响。
- 会话时区固定为 `+00:00`，`datetime` 列按 UTC 读写，和 SQLite 的 `datetime('now')` 语义一致。
- `mysql2` 是可选依赖（`optionalDependencies`）：未安装时只有切到 `mysql` 才会报错，SQLite 路径不受影响。

## 验证

```sh
npm test               # 等价于 node --test "tests/*.test.js"
npm run test:py        # Python 侧车回归测试（标准库 unittest，无需 pytest）
node lib/interaction/api/cli.js build --ticker BABA --home /path/to/workspace
node lib/interaction/api/cli.js query --ticker AAPL --home /path/to/workspace --metrics 毛利率 --periods 2025Q1
```

## 契约

数据契约（表结构、指标目录、期间口径、来源标记）以代码与配置为唯一来源：

- 表结构：`lib/infra/db/schema.js`（一份声明同时生成 SQLite 与 MySQL 两种方言，两者不会再漂移）
- 指标目录：`config/statement/metric-catalog.json`（`invest_metrics` 工具直接反映其内容）
- 期间口径：`SINGLE_Q` / `CUMULATIVE` / `FY`，单季由累计差分还原（Q2=QTD6−Q1、Q3=QTD9−QTD6、Q4=FY−QTD9），累计链断裂时跳过而不是硬算
- 架构约束：`tests/architecture-layers.test.js`（分层依赖方向由测试强制）

## 数据获取与存储（自动回补）

优先读取本地 fin.db；当请求的数据缺失时自动触发采集并入库（每个领域服务都有 query / build / forceBuild 三态：query 只读、build 先查缺失再补建、forceBuild 直接重建）：

- `invest_financial_query`：显式指定 metrics 且某些「指标 × 期间」在本地缺失时，自动执行 invest_build（数据存入 fin.db），随后用新数据重建结果表；返回值的 `backfilled` / `warnings` 标明回补情况。可用 `autoBuild: false` 关闭。
- `invest_segment_query`：本地分部数据为空时自动触发 build；显式给出 `periods`，或 `quarters` / `limit` 指定最近窗口而缺口季度时，只下载并筛选对应财报，把解析结果增量合并到 fin_segment / fin_segment_value，不删除窗口外已有的正确数据。仅按 H1/H2 披露的发行人不强制补季度；`force: true` 仍全量重建。同样支持 `autoBuild: false`。
- 美股的季度业绩公告（6-K）只接真实业绩新闻稿，读取附件时跳过 XBRL 渲染页和法务附件；年度/季度报告保留已有文件，避免重复下载。
- 所有结构化财务数据（三大表、分部、公司档案所用指标）均以 fin.db 为唯一存储；下载的财报文件放工作空间 financial_reports/<TICKER>/（按公司代码分目录，如 BABA、00700）。
- `invest_build` 默认只补齐本地缺失的期间（本地期数已够则直接返回 `skipped: true`）；`force: true` 为强制重建，必须同时给出 `startPeriod` / `endPeriod`（如 2024Q1 / FY2025），只重抓该窗口内的数据，窗口外的历史保留不动。

## 电话会议纪要（Earnings Call）

`invest_earnings_call` 抓取上市公司业绩电话会的逐字稿（Earnings Call Transcript），按季度落成本地 Markdown 文件；**默认只取英文原文**，需要时显式传 `translate: true` 才同时生成中英对照版。

### 数据源与覆盖范围

- 数据源：stockanalysis.com，免费、免鉴权，覆盖**美股与港股**（A 股无英文电话会，会自动返回空结果）。
- 入口 URL：`https://stockanalysis.com/quote/<市场>/<代码>/transcripts/<id>-q<N>-<年>/`，例如腾讯 2026Q3 为 `/quote/hkg/0700/transcripts/731168-q3-2026/`。
- 相关配置见 `config/earningsCall/earnings-call.json`：`baseUrl`、`searchPath`、`timeoutMs`（30000）、`retries`（2）、`requestIntervalMs`（600，请求间隔）、`defaultPeriods`（8）、`maxPeriods`（24）、`minWords`（300，低于此词数视为抓取失败的残页）。

### 文件布局

一期一个文件，英文原文与中文对照版是**同目录的兄弟文件**：

```
<workspace>/earnings-call/<TICKER>/
├── 2026-Q3.md        # 英文原文纯净版
└── 2026-Q3.zh.md     # 中英对照版（每轮先英文原文块，紧跟中文译文块）
```

中文对照版是**逐轮交错**的，而不是把中文单独堆在文末：每轮先输出 `**Speaker** \`[mm:ss]\`` 的英文原文块，紧接着输出 `**Speaker（中译）**` 的原文同名发言人中文译文块，便于左右对照。文件头部有一行 `> 中英对照版本：每轮发言先列英文原文，再列中译文` 说明，末尾附一行「中译文由 AI 生成，仅供参考；引用请以英文原文为准」。

翻译范围是**正文全部轮次**，包括业绩陈述与问答，不做概括、不省略句子。

### 三个模式（query / build / force）

与其它领域服务一致的三态，默认 `build`：

| 模式 | 行为 |
| --- | --- |
| `query` | 只读本地已有纪要，不联网 |
| `build`（默认） | 先查本地，只抓取**缺失**的季度；已有则跳过 |
| `force` | 强制重建，**必须**用 `startPeriod` / `endPeriod` 指定窗口 |

```
invest_earnings_call { "ticker": "00700" }                      # 补齐缺失季度（默认 8 期）
invest_earnings_call { "ticker": "00700", "mode": "query" }      # 只看本地有哪些
invest_earnings_call { "ticker": "00700", "periods": "2026Q3" }  # 只抓指定季度
invest_earnings_call { "ticker": "00700", "mode": "force", "startPeriod": "2026Q1", "endPeriod": "2026Q3" }
```

### 翻译引擎的解析顺序

三档优先级，前两档不可用时才降级：

1. `options.translator` —— 调用方注入的 `(text) => Promise<string>`，CLI / 测试用。
2. `config.llm` —— 任意 OpenAI 兼容端点（`baseUrl` + `model`），需要 API key。
3. **宿主自身 LLM** —— DSH 宿主已鉴权的 LLM 服务，**零配置**，开启翻译时默认走这条。

**翻译默认关闭**：`config/earningsCall/earnings-call.json` 里 `translate.enabled` 为 `false`，不传 `translate` 时不会调用任何 LLM，只落英文原文。需要中文对照版时按单次调用传 `translate: true`（工具参数或 CLI `--translate`），它会覆盖配置里的 `enabled`。已存在的中文对照版直接复用，不会重复翻译。

三档引擎都不可用时不会报错中断：抓取本身照常成功，只是返回「中文版未生成」及原因。

分词与并发由 `translate.chunkChars`（3500 字符/段）与 `translate.concurrency`（4 并发）控制，`maxRetries` 控制单段失败重试。

### 纪要内容的结构化程度

存下来的是纯 Markdown 逐字稿，不是结构化财务数据（不写 fin.db）：干净、可 diff、可全文检索，也便于直接喂给 LLM 做问答。各季度公告里的**数字**仍然走三大表与分部库，两者职责分开。

### 局限性

- 只覆盖有英文电话会的市场，A 股无来源。
- 逐字稿由 stockanalysis.com 转写，发言人姓名与时间戳依赖其原始标注。
- 中文译文由 LLM 生成，专业术语与数字以英文原文为准。

## 交易策略回测（Turtle / VSA / Trend / MeanRev / High52）

交易策略复用主仓的四层结构（不再单独成切片），依赖只能自上而下：

| 层 | 目录 | 职责 |
| --- | --- | --- |
| L4 基建 | `lib/infra/futu/kline.js` | 从 futu OpenD 取日线（`scripts/fetch_kline_json.py`，`request_history_kline` 分页），写入 `fin_kline`；窗口已被缓存覆盖且 7 天内更新过时直接复用 |
| L3 领域 | `lib/domain/strategy/` | 纯计算模块（指标、海龟/VSA 信号、撮合、收益指标；不读写数据库、不发网络请求）+ `backtest.js` 服务（标的 + 区间 + 资金 + 参数 → 收益，`query` / `build` / `forceBuild` 三态，按参数哈希 + 数据哈希复用 `fin_backtest_run`）|
| L2 业务 | `lib/application/strategy/` | 参数解析、参数组装、结果信封（`params` / `routes` / `tools`）|
| L1 交互 | `lib/interaction/` | `api/cli.js` 的 `strategy-*` 命令、`api/webApi.js` 的 `/invest/api/strategy/*` 路由、`view/backtestMarkdown.js` 渲染 |

已注册七个策略：`turtle`（海龟交易法）、`vsa`（VSA 量价分析）、`trend`（趋势跟踪：双均线/TSMOM）、`meanrev`（均值回归：布林带/RSI-2）、`livermore`（利弗莫尔关键点）、`high52`（52 周新高动量）、`vcp`（VCP 波动收缩）。新增策略只需在 `lib/domain/strategy/registry.js` 加一条注册项与参数表，门面与页面菜单会自动带上（工具文案、CLI usage、Markdown 标题、Web 菜单均从注册表派生）。

海龟交易法（首期仅多头、系统 1，系统 2 与做空只留配置位）：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `entryPeriod` | 20 | 唐奇安通道入场周期（突破前 N 日最高价） |
| `exitPeriod` | 10 | 唐奇安通道离场周期（跌破前 N 日最低价） |
| `atrPeriod` / `atrMethod` | 20 / `wilder` | ATR 周期与算法 |
| `stopAtrMultiple` | 2 | 止损 = 入场价 − 2N（`stopMode=last_entry` 按最近一次加仓价，`first_entry` 按首次入场价） |
| `riskPerUnitPct` | 1 | 每单位风险占权益百分比；头寸 = 风险预算 ÷（止损倍数 × N），按每手股数向下取整 |
| `maxUnits` / `addOnAtrMultiple` | 4 / 0.5 | 最多 4 单位，每上涨 0.5N 加一单位 |
| `entryTrigger` / `exitTrigger` | `close` / `touch` | 收盘价确认入场；离场按盘中触及 |
| `volumeConfirm` | `true` | 要求突破放量：突破当根量 ≥ 前 `volumePeriod` 日均量 × `volumeMultiple`，不满足则视为假突破不入场 |
| `volumePeriod` / `volumeMultiple` | 20 / 1 | 量能均线周期与放量下限（量比口径，基准**不含**当根；1.0× 表示不缩量即可） |
| `volTargetPct` | 0 | 年化波动率目标（0 = 关闭，沿用 ATR 风险预算）。>0 时头寸改按「目标波动 ÷ 已实现波动」缩放，已实现波动 = N ÷ 价格 × √252 |
| `maxPositionPct` | 100 | 单标的最大仓位占净值（波动率目标化与风险预算共用的上限） |
| `allowShort` | `false` | 首期不支持做空（传 true 会显式报错） |

VSA 量价分析（Wyckoff 的量化版本，逐根判定价差 / 收盘位置 / 量比，仅多头、单单位）：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `atrPeriod` / `atrMethod` | 20 / `wilder` | ATR 周期与算法 |
| `spreadPeriod` / `volumePeriod` | 20 / 20 | 均幅与均量周期，相对度量都以它们为分母 |
| `closeLookback` | 20 | 前 N 日高低点回看，用于判定新低 / 新高 |
| `trendPeriod` | 50 | 趋势过滤均线周期 |
| `entries` | `either` | 入场信号：`test`（No Supply：下跌 + 窄幅 + 缩量 + 收盘偏强，可要求回测前低）/ `stopping`（放量止跌）/ `either` |
| `narrowSpreadRatio` / `wideSpreadMultiple` | 0.8 / 1.5 | 窄幅与宽幅判定（相对均幅的倍数） |
| `noSupplyVolumeRatio` / `ultraVolumeMultiple` | 0.7 / 2 | 缩量与超量判定（相对均量的倍数） |
| `closeUpperFraction` / `closeLowerFraction` | 0.6 / 0.4 | 收盘强势线与弱势线（在当根价差中的位置） |
| `testTolerancePct` | 0.5 | 回测前低的容差（%） |
| `requireSupportTouch` | `false` | 是否要求入场同时回测前低（默认关闭：与窄幅缩量叠加后信号过稀） |
| `requireTrend` | `true` | 入场要求收盘价在趋势均线之上 |
| `stopAtrMultiple` / `stopBufferAtr` / `riskCapAtrMultiple` | 2 / 0.25 / 3 | 止损备用位；信号根低点下方缓冲；风险距离上限 |
| `riskPerUnitPct` / `maxPositionPct` | 1 / 25 | 风险预算与单标的最大仓位占比 |
| `exitAtrMultiple` | 3 | 自入场后最高收盘价回撤 N 倍 ATR 离场 |
| `exitOnNoDemand` / `exitOnUpthrust` / `exitOnClimax` | true / true / true | 无量上涨、上冲回落、买入高潮离场 |
| `upthrustVolumeRatio` | 1.5 | 上冲回落的放量下限（量比）：突破前高必须伴随放量才算供给出现 |
| `minHoldBars` | 3 | VSA 类离场的最短持有日数（追踪止损不受此限制） |
| `volTargetPct` | 0 | 年化波动率目标（0 = 关闭，沿用风险预算口径） |

趋势跟踪（`trend`：只在趋势向上时持仓，多头单笔、无加仓）：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `mode` | `dual_ma` | 趋势判定：`dual_ma`（快均线 > 慢均线）/ `tsmom`（收盘价高于 `tsmomPeriod` 日前收盘）/ `both`（两者同时满足） |
| `fastPeriod` / `slowPeriod` | 50 / 200 | 快慢均线周期，必须 `fastPeriod < slowPeriod` |
| `tsmomPeriod` | 252 | 动量回看周期（交易日，252 ≈ 12 个月） |
| `atrPeriod` / `atrMethod` | 20 / `wilder` | ATR 周期与算法 |
| `stopAtrMultiple` | 3 | 保护性止损 = 入场价 − N 倍 ATR |
| `trailingAtrMultiple` | 0 | 吊灯移动止损（自入场后最高收盘价回撤 N 倍 ATR），0 = 关闭 |
| `riskPerUnitPct` / `maxPositionPct` | 2 / 100 | 单笔风险占净值、单标的最大仓位 |

均值回归（`meanrev`：买超跌、卖回归，多头单笔）：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `mode` | `either` | 入场：`bollinger`（收盘跌破下轨）/ `rsi2`（RSI(2) ≤ `rsiEntry`）/ `either` |
| `bandPeriod` / `bandMultiple` | 20 / 2 | 布林带周期与标准差倍数（下轨 = 均线 − k × 总体标准差） |
| `rsiPeriod` / `rsiEntry` / `rsiExit` | 2 / 10 / 70 | RSI 周期、入场上限、反向出场下限（Connors 口径为 RSI(2) < 10） |
| `exitMode` | `middle` | 出场：`middle`（回到中轨）/ `opposite`（RSI 回到 `rsiExit`）/ `either` |
| `maxHoldBars` | 10 | 时间止损（持有超过 N 根未回归即离场，0 = 不限） |
| `trendPeriod` / `requireUptrend` | 200 / `true` | 趋势过滤均线与开关：只买上行趋势中的回调（Connors 原始结论的前提） |
| `atrPeriod` / `atrMethod` | 20 / `wilder` | ATR 周期与算法 |
| `stopAtrMultiple` | 3 | 灾难止损 = 入场价 − N 倍 ATR |
| `riskPerUnitPct` / `maxPositionPct` | 2 / 100 | 单笔风险占净值、单标的最大仓位 |

52 周新高动量（`high52`：George-Hwang 的「新高惯性」，收盘创出前 N 日新高入场，多头单笔、无加仓）：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `lookbackPeriod` | 252 | 新高的回看根数，**不含当根**（252 ≈ 一个交易年，即「52 周新高」） |
| `exitMaPeriod` | 50 | 离场均线：收盘跌破该均线即离场（「价格领先」这条论点结束） |
| `requireMomentum` / `tsmomPeriod` | `false` / 252 | 双确认：新高的同时要求收盘仍高于 `tsmomPeriod` 日前收盘（时序动量，Antonacci 双动量的时序那一半） |
| `volumeConfirm` / `volumePeriod` / `volumeMultiple` | `false` / 20 / 1 | 放量确认：当根量 ≥ 前 `volumePeriod` 日均量 × `volumeMultiple`（基准不含当根），拒绝薄量突破 |
| `atrPeriod` / `atrMethod` | 20 / `wilder` | ATR 周期与算法 |
| `stopAtrMultiple` | 3 | 保护性止损 = 入场价 − N 倍 ATR |
| `trailingAtrMultiple` | 0 | 吊灯移动止损（自入场后最高收盘回撤 N 倍 ATR），0 = 关闭，此时离场只看 `exitMaPeriod` 均线 |
| `riskPerUnitPct` / `maxPositionPct` | 2 / 100 | 单笔风险占净值、单标的最大仓位 |

`high52` 只做时序动量（单个标的自己跟自己比）；横截面相对动量（Antonacci 双动量的另一半）需要多标的排名，单标的回测里没有可比的横截面，故未实现——要相对动量请用 `trend` 的 `mode: both` 配合自建股票池比较。

VCP 波动收缩（`vcp`：米内尔维尼的 volatility contraction pattern，基底内回撤逐次收窄 + 缩量 + 放量突破，多头单笔、无加仓）：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `trendPeriod` / `trendSlopeBars` | 200 / 20 | 第二阶段模板：收盘在趋势均线上方，且均线高于 N 根前 |
| `maxFromHighPct` | 25 | 距 52 周高点的最大回撤（%），超过即不算处在上升趋势中 |
| `baseLookback` | 120 | 基底回看根数：只在这个窗口里找收缩 |
| `reversalPct` | 3 | 摆动点（zigzag）确认幅度：自高点回落该比例才确认一个高点 |
| `minContractions` / `maxContractions` | 2 / 4 | 要求的最少收缩次数与最多纳入的收缩次数（取最近几次） |
| `contractionRatio` | 0.8 | 后一次回撤深度不得超过前一次的这个比例——**这条是 VCP 的定义**，不满足就不是收缩而是震荡 |
| `maxBaseDepthPct` | 35 | 单次收缩的最大深度（%），太深说明供给没被消化 |
| `dryUpPeriod` / `volumePeriod` / `dryUpRatio` | 10 / 50 / 0.8 | 基底缩量：短均量 / 长均量 ≤ 该比值 |
| `breakoutVolumeMultiple` | 1.5 | 突破当根量比下限（相对 `volumePeriod` 日均量） |
| `exitMaPeriod` | 50 | 离场均线：收盘跌破即离场 |
| `atrPeriod` / `atrMethod` | 20 / `wilder` | ATR 周期与算法 |
| `stopAtrMultiple` | 2 | 保护性止损 = 入场价 − N 倍 ATR |
| `trailingAtrMultiple` | 0 | 吊灯移动止损（自入场后最高收盘回撤 N 倍 ATR），0 = 关闭 |
| `riskPerUnitPct` / `maxPositionPct` | 2 / 100 | 单笔风险占净值、单标的最大仓位 |

`vcp` 的摆动点带 `confirmedAt`（确认那一根），规则看不到「当时还不知道」的枢轴，所以不会用未来数据；离场有三条：跌破离场均线、跌破**入场时最后一次收缩的低点**（论点失效）、可选的吊灯止损。信号很稀疏——一个基底要走完 2–4 次逐次收窄的回撤才成立，样本期短的标的可能一笔都没有，这是设计意图而非缺陷。

利弗莫尔关键点（`livermore`：不到关键点不入场，试探建仓 + 金字塔加码 + 快速止损）：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `trendPeriod` / `trendSlopeBars` | 150 / 20 | 趋势均线与斜率回看：只在均线上方且均线高于 N 根前时做持续突破 |
| `swingLookback` | 20 | 关键点回看周期（前 N 根最高价，**不含当根**） |
| `consolidationLookback` / `consolidationMinBars` / `consolidationMaxAtrMultiple` | 20 / 10 / 3 | 整固箱体的回看根数、最少根数与最大宽度（N 的倍数） |
| `requireConsolidation` | `true` | 是否要求突破前存在足够紧的箱体 |
| `entries` | `continuation` | 关键点类型：`continuation`（持续突破）/ `reversal`（下跌趋势里破近期反弹高点）/ `either` |
| `entryTrigger` | `close` | 突破判定：`close`（收盘穿越）/ `touch`（盘中触及，易被假突破骗） |
| `breakoutAtrMultiple` | 0.25 | 穿越幅度下限（N 的倍数），过滤贴线突破 |
| `closeUpperFraction` | 0.6 | 收盘须落在当根振幅上沿的比例（长上影线不算突破） |
| `volumeConfirm` / `volumePeriod` / `volumeMultiple` | `true` / 20 / 1.5 | 量能确认：当根量 ≥ N 倍前 M 根均量 |
| `confirmBars` | 1 | 突破后需连续几根收盘站在关键点之上（1 = 当根确认） |
| `reversalLookback` | 30 | 反转关键点的回看周期（最近的反弹高点） |
| `maxLossPct` / `stopAtrMultiple` | 10 / 2 | 10% 规则：若 2N 止损距离已超过价格的 `maxLossPct`%，**放弃该笔交易**（不是放宽止损）；0 = 关闭 |
| `probeFraction` / `addOnAtrMultiple` / `addScale` / `maxUnits` | 0.5 / 1 / 0.6 / 4 | 首仓为满仓规模的 0.5，每上涨 1N 加 1 单位，规模按 0.6^k 递减，最多 4 单位 |
| `stopMode` | `last_entry` | 止损锚定：`last_entry`（随加仓抬升，与海龟一致）/ `first_entry`（锚定首仓，不抬升） |
| `riskPerUnitPct` / `maxPositionPct` | 1 / 100 | 单单位风险占净值、单标的最大仓位 |
| `volTargetPct` | 0 | 波动率目标（>0 时改用波动率定头寸，再乘金字塔系数） |
| `exitOnKeyPointBreak` / `exitBreakLookback` | `true` / 10 | 收盘跌破入场时冻结的出场关键点（前 N 根最低价）即离场 |
| `exitOnTrendBreak` | `false` | 收盘跌破趋势均线即离场 |
| `trailingAtrMultiple` | 3 | 自入场后最高收盘回撤 N 倍 ATR 离场（0 = 关闭） |
| `maxHoldBars` / `timeStopMinGainAtr` | 0 / 1 | 时间止损：持有 N 根后浮盈仍不足 1N 即离场（0 = 关闭） |
| `extensionAtrMultiple` | 0 | 过热离场：收盘高出趋势均线 N 倍 ATR（0 = 关闭） |

用法：

```sh
# CLI
node lib/interaction/api/cli.js strategy-list
node lib/interaction/api/cli.js strategy-run --ticker AAPL --start 2022-01-01 --end 2024-12-31 --capital 100000
node lib/interaction/api/cli.js strategy-run --ticker 00700 --start 2022-01-01 --end 2024-12-31 --params '{"entryPeriod":55}'
node lib/interaction/api/cli.js strategy-run --ticker AAPL --start 2022-01-01 --end 2026-06-30 --strategy vsa
node lib/interaction/api/cli.js strategy-run --ticker AAPL --start 2022-01-01 --end 2026-06-30 --strategy trend --params '{"mode":"tsmom"}'
node lib/interaction/api/cli.js strategy-run --ticker 00700 --start 2022-01-01 --end 2026-06-30 --strategy meanrev --params '{"mode":"rsi2"}'
node lib/interaction/api/cli.js strategy-run --ticker AAPL --start 2022-01-01 --end 2026-06-30 --strategy livermore --params '{"entries":"either","confirmBars":2}'
node lib/interaction/api/cli.js strategy-run --ticker AAPL --start 2021-01-01 --end 2026-06-30 --strategy high52 --params '{"requireMomentum":true}'
node lib/interaction/api/cli.js strategy-run --ticker AAPL --start 2021-01-01 --end 2026-06-30 --strategy vcp --params '{"minContractions":3,"maxFromHighPct":15}'
node lib/interaction/api/cli.js strategy-query --ticker AAPL --limit 5
node lib/interaction/api/cli.js strategy-query --runId bt_0123456789abcdef
# 期望动作偏差分析（buy/add/exit/hold，只给一个观察日，窗口由回看年限反推）
node lib/interaction/api/cli.js strategy-explain --ticker AAPL --date 2024-06-28 --action buy
node lib/interaction/api/cli.js strategy-explain --ticker 00700 --date 2024-06-28 --action exit --lookbackYears 3
```

- 工具：`invest_strategy_list` / `invest_strategy_detail` / `invest_strategy_run` / `invest_strategy_query` / `invest_strategy_explain`（诊断型，见下节「策略诊断」）。
- CLI：`strategy-list` / `strategy-detail` / `strategy-run` / `strategy-query` / `strategy-explain`，与工具一一对应，输出同一个 JSON 契约。
- Web：`GET /invest/api/strategy/list`、`/invest/api/strategy/run?ticker=...&start=...&end=...[&capital][&strategy][&params][&force]`、`/invest/api/strategy/runs?ticker=...|runId=...`、`/invest/api/strategy/explain?ticker=...&date=...[&action][&strategy][&params][&capital][&lookbackYears]`；`params` 为 URL 编码的 JSON。

成本与口径：默认资本 1,000,000（币种随标的市场），佣金 3bps、滑点 2bps、A 股卖出印花税 5bps，信号次日开盘成交；止损/加仓按盘中触发价与开盘价孰差成交。指标含总收益、CAGR、年化波动与算术年化（两者之差即波动拖累）、夏普、最大回撤、卡玛、胜率、盈亏比、仓位暴露、买入持有基准与 alpha，另按已完成交易给出 Kelly 建议仓位（同时给半凯利；样本无亏损或无盈利时会显式说明分数无定义/为 0，不硬凑一个数）。局限：仅日线、仅多头、无分红再投资与融资成本，停牌日按缺失处理；结果用于策略研究，不构成投资建议。

VSA 是低频策略：2021-01 至 2026-06 的日线上，AAPL 3 笔、00700 7 笔，仓位暴露约 3%–5%，同期收益 +4.11% / +0.48%（买入持有 +130.12% / −15.59%）。它衡量的是“少数几次供需转折”的质量，不适合与高暴露趋势策略直接比收益；要看资金效率应同时看暴露度与 alpha。样本量仅 3–7 笔，参数微调会显著改变结果，调参结论不具统计意义，默认参数即为推荐值。

海龟的量能确认默认开启，下限为 1.0×（量比 = 突破当根量 ÷ 前 20 日均量，基准不含当根），即只要求“突破时不缩量”，不要求额外放量。同一区间的对照（AAPL，2021-01 至 2026-06）：无过滤 +107.92%（22 笔、暴露 39.0%、夏普 1.04）→ 1.0× +102.39%（20 笔、暴露 37.2%、夏普 1.02）→ 1.2× +85.21% → 1.5× +33.78%（12 笔、暴露 16.4%、夏普 0.43）→ 2.0× +16.31%。可见阈值越严收益越低，但暴露同步下降；1.0× 几乎不损收益而保留缩量过滤，故设为默认。想要裸通道突破传 `volumeConfirm: false`，追求更强过滤把 `volumeMultiple` 调到 1.5–2.0（代价见上表：收益显著下降）。

四个策略在同一窗口（2021-01-01 至 2026-06-30，前复权日线，AAPL 1378 根 / 00700 1347 根，资本 10 万 / 100 万，默认参数）上的实测，供横向参考：

| 策略 | AAPL 收益 / 最大回撤 / 夏普 / 笔数 | 00700 收益 / 最大回撤 / 夏普 / 笔数 |
| --- | --- | --- |
| `turtle` | +102.39% / 8.84% / 1.02 / 20 | +9.02% / 13.86% / −0.00 / 23 |
| `trend`（dual_ma 50/200） | −3.08% / 9.85% / −0.42 / 10 | +5.93% / 9.05% / — / 4 |
| `trend`（tsmom 252） | +7.08% / 14.91% / −0.05 / 18 | −3.29% / — / — / — |
| `meanrev`（bollinger 20/2） | +0.95% / 4.15% / −0.76 / 15 | +3.28% / 2.38% / — / 11 |
| `meanrev`（rsi2） | −8.55% / 10.35% / −1.02 / 41 | +3.86% / 3.53% / — / 30 |
| 买入持有 | +130.12% | −15.59% |

结论直说：在这两只标的的五年样本上，四条新路径都没跑赢各自标的的海龟基线，夏普也多为负——趋势跟踪被 2022 年的假突破连续止损，均值回归在一路新高（AAPL）或结构反转（00700）里赚不到大波段。这不是实现有 bug，而是样本内“单一标的 + 单一窗口”的典型噪声：均值回归本就更适合 A 股/红利类震荡标的，趋势跟踪更适合长牛指数。**不要据此认定某个策略更优**，换标的、换窗口、做参数扫描再下结论。

### 策略诊断（为什么没按预期买卖）

`invest_strategy_explain` 回答「指定某一天 + 我期望的动作，每个策略的指标读到什么、够不够阈值，要改什么配置才能让它做到」。时间参数是**单个观察日**，不是区间：程序按回看年限（默认 2 年）自己取历史，只用观察日及之前的 K 线，所以诊断不会泄漏未来价格。

```sh
# CLI
node lib/interaction/api/cli.js strategy-explain --ticker AAPL --date 2024-06-28 --action buy
# Web
# GET /invest/api/strategy/explain?ticker=AAPL&date=2024-06-28&action=buy
# 页面：交易策略 tab → 面板右上角切到「动作偏差分析」→ 选观察日与期望动作 → 运行诊断
```

参数：`ticker`、`date`（`YYYY-MM-DD`）必填，`date` 落在非交易日时自动取之前最近一根；`action` 取 `buy`（买入建仓，默认）/ `add`（加仓）/ `exit`（卖出离场）/ `hold`（持有不动），也接受中文别名「买入/建仓/加仓/卖出/离场/持有/不动」；`strategy` 默认 `turtle`；`params` 为 JSON 对象或 JSON 字符串，覆盖该策略默认参数；`lookbackYears` 是回看年限（默认 2，最小 1），只影响预热与持仓状态是否算得出来；`capital` 同回测。

四段输出：

1. **策略横向对照**：同一根 K 线、同一个期望动作下，每个策略是否满足、通过几个条件、还差哪几条、当日是否持仓。某个策略算不出来时会标注 error 而不是静默跳过。
2. **各策略关键指标对照**：逐个策略展开——先给观察日的指标快照（收盘、ATR、通道上/下沿、均线、量比等，随策略而异），再按「条件 | 阈值要求 | 当日实际 | 结果 | 差距 | 可调参数」逐条列出它的门槛。`buy`/`hold` 看建仓门，`add` 看加仓门，`exit` 看离场门。
3. **未执行该动作的原因**：按策略分组，把不符的条件写成一句可读的话，例如「「通道突破」未满足：要求 收盘 > 101.5016，实际 收盘 99.7405（差距 1.7611）」。`hold` 的语义相反——门被触发才算未满足，原因文案变成「「通道突破」已触发：要求 …，实际 …」。
4. **若要实现该动作，需要修改的配置**：按策略分组，每条给出参数名、当前值、建议值、它对应哪个条件、以及配置位置 `config/strategy/strategy.json → strategies.<id>.params.<param>`。建议值是「当天行情下刚好能通过」的临界值，改完应重跑回测确认整体绩效没有变差。没有可调项时（差距来自行情本身，放宽参数也不会在当天触发），会提示切换到当天确实满足期望的其它策略，或说明只能换观察日。

两处口径值得注意：诊断看的是**观察日单根**的门条件，与回测「信号次日开盘成交」一致，所以条件全过但窗口已到末根时不会有成交记录，`notes` 会写明；加仓/离场在空仓时最先卡在「已有持仓」，`notes` 会提示先看「买入建仓」。

## 期权组合推荐（凯利公式定仓）

给定「某股票在未来某日会到什么价格」以及「你有多确定」，在期权链上找出期望最高的组合并给出建议张数。期权数据来自 futu OpenD（`get_option_expiration_date` + `get_option_chain` + `get_market_snapshot` 批量取价），落 `option/` 目录下的 JSON，不进 `fin.db`。

| 层 | 目录 | 职责 |
| --- | --- | --- |
| L4 基建 | `lib/infra/futu/option.js`、`lib/infra/option/store.js` | OpenD 期权链与批量快照（`scripts/fetch_option_chain_json.py`）、合约池落盘与历史快照读取 |
| L3 领域 | `lib/domain/option/` | 纯计算：`normal.js`（正态/对数正态）、`probability.js`（信心指数 → 漂移）、`payoff.js`（BS 定价、组合估值、最大盈亏/盈亏平衡）、`kelly.js`（凯利分数与定仓）、`strikes.js`（合约池、流动性筛选、ATM IV）、`strategies.js`（七族候选生成）+ `recommend.js`（服务，`queryRecommendations` / `buildRecommendation` / `forceBuildRecommendation` 三态） |
| L2 业务 | `lib/application/option/` | `routes.js` 参数组装与结果信封、`tools.js` 工具描述 |
| L1 交互 | `lib/interaction/` | `api/cli.js` 的 `option-*` 命令、`api/webApi.js` 的 `/invest/api/option/*` 路由、`view/optionMarkdown.js` 渲染 |

### 信心指数怎么变成概率

`confidence` 是一个**分位数**，不是波动率倍数：`confidence = 80` 表示你认为标的在目标日达到（看涨）或跌破（看跌）目标价的概率是 80%。市场给出分布的形状（年化波动率，取 IV 与 HV 的加权），你给出中位数落在哪里——两者的差额就是这个推荐的全部 alpha。

由此反解年化漂移：

```
ln(P/S0) = (mu - sigma^2/2) * tau + sigma * sqrt(tau) * z
z = invPhi(1 - score)   // 看涨：P(S_T >= P) = score
z = invPhi(score)       // 看跌：P(S_T <= P) = score
```

解出的漂移按 `kelly.driftCapAnnualPct`（默认 150%/年）截断，截断时会明确写进 warnings——「我 99% 确定它会翻十倍」不该悄悄变成夸张的仓位。信心分低于 50 视为没有方向性观点，`input` 族会直接报错并建议改用 `classic`。

### 七个策略族

| id | 名称 | 说明 | 需要用户输入 |
| --- | --- | --- | --- |
| `input` | 用户观点推荐 | 按目标日/目标价/信心分挑最优单腿与方向性价差 | ✅ |
| `vertical` | 垂直价差 | 牛市看涨价差、熊市看跌价差，以及同向的两种信用价差 | — |
| `straddle` | 跨式 | 同价买 Call + Put，博大幅波动 | — |
| `strangle` | 宽跨式 | 虚值买 Call + Put，成本更低但需要更大幅度 | — |
| `iron_condor` | 铁鹰式 | 卖两侧虚值、买更虚的翼部，博区间震荡与波动率回落 | — |
| `butterfly` | 蝶式 | 买两端、卖两倍中心，博落在中心行权价 | — |
| `classic` | 经典编排 | 按 IV/HV 环境在上面几族里自动挑 | — |
| `all` | 全族并行 | 所有族一起跑，结构相同的合并成一条并标注来源族 | — |

七个"族"与 `all` 的选择器是平级的：`vertical`/`straddle` 等经典族**不依赖**用户的观点输入，`input` 才是由观点驱动的那个——这正是"经典策略推荐"与"基于用户输入的推荐"平行的含义。结构完全相同的候选（例如牛市看涨价差既是 `input` 的模板也是 `vertical` 的产出）会合并成一条，`families` 字段列出所有提出的族。

### 凯利定仓

组合的盈亏在到期价格网格（`kelly.gridPoints` 个点，按校准后的分布加权）上估值，得到胜率 `p`、赔率 `b`：

```
f* = (p(b+1) - 1) / b
实际比例 = f* × kelly.fraction（默认 0.25 季度凯利），上限 kelly.maxFraction（默认 35%）
张数 = floor(资金 × 实际比例 / 每张最大亏损)
```

`f* ≤ 0`、期望收益率低于 `kelly.minExpectedReturn`、或按比例算出的资金买不起一张时，候选会被拒绝并写明原因——被拒列表会出现在报告里，「本次没有推荐」和「你的筛选条件把一切都过滤掉了」是两件事。

### 用法

```sh
invest_option_chain { "ticker": "AAPL" }                       # 看本地有没有链
invest_option_chain { "ticker": "AAPL", "build": true }        # 缺失时采集
invest_option_recommend {
  "ticker": "AAPL", "date": "2027-01-15", "price": 220, "confidence": 80, "capital": 100000
}
invest_option_recommend { "ticker": "AAPL", "strategy": "classic" }   # 不需要观点
invest_option_recommend { "ticker": "AAPL", "strategy": "iron_condor", "force": true }
invest_option_runs { "ticker": "AAPL" }                        # 历史推荐
invest_option_runs { "runId": "opt_..." }                      # 单次明细
```

```sh
# CLI
node lib/interaction/api/cli.js option-strategies
node lib/interaction/api/cli.js option-recommend --ticker AAPL --date 2027-01-15 --price 220 --confidence 80
node lib/interaction/api/cli.js option-runs --ticker AAPL

# Web
# GET /invest/api/option/strategies
# GET /invest/api/option/recommend?ticker=AAPL&date=2027-01-15&price=220&confidence=80
# GET /invest/api/option/runs?ticker=AAPL
```

相同输入 + 相同的期权快照会复用已存结果（`cached: true`），`force: true` 强制重算。推荐结果按凯利分数排序，`topN`（默认 5）进主表，其余进 `candidates`。

### 报告包含什么

输入与市场快照（现价、IV/HV/混合波动率、到期日、合约池规模）、校准后的价格分布（漂移、达标概率、5/25/50/75/95 分位）、推荐组合主表（族、结构、腿、最大盈亏、盈亏平衡、胜率、赔率、`f*`、建议张数、期望收益、净 delta）、策略族横向对比、逐条明细与推荐理由、被拒候选与原因。

### 口径与局限

- 组合在**目标日**按 Black-Scholes 估值，不是在到期日——离到期不足一天时退化为内在价值。这是刻意的：你关心的是"到那天我能赚多少"，而不是"拿到到期"。
- 波动率默认取 IV（`kelly.volSource`），IV 缺失时回落 HV，两者都没有就报错而不是硬算。
- 合约池会按成交额、持仓量、买卖价差、delta 区间筛选（`config/option/option.json → chain.*`），被过滤的合约数与原因会写进报告。
- 裸卖空默认禁止（`recommend.allowNakedShort: false`），因为凯利公式在无界亏损上的定仓没有意义。
- 这是**决策辅助**，不是投资建议；概率来自你自己的信心分，模型误差与滑点都会让实际结果偏离。



`invest_diagnose` 输出一份指定个股的诊断报告：先由**协调者**装配统一证据包，再让委员会成员各自独立给出交易建议，检出分歧时开多轮讨论，最后汇总成一份带结论、分歧记录与证据覆盖说明的 Markdown 报告。

```sh
invest_diagnose { "ticker": "BABA" }
invest_diagnose { "ticker": "00700", "roles": "fundamental,technical,buffett" }
invest_diagnose { "ticker": "BABA", "maxSteps": 20, "maxRounds": 0 }   # 只跑首轮、直接收敛
```

诊断只提供工具入口（无 CLI / Web 路由）：它需要 LLM 与宿主子 agent，两者都来自当前 DSH 会话。

工具输出的正文只是摘要版；每次运行结束后插件会把**完整报告**写到 `<workspace>/diagnosis/reports/<TICKER>-diagnosis-<YYYYMMDD-HHMMSS>.md`，并在正文末尾给出可点击的「打开」链接（指向该文件的绝对路径，Web 客户端点击后在侧栏预览）与纯文本绝对路径。完整报告 = 工具正文（结论 / 各成员观点 / 分歧 / 专家提问 / 证据包覆盖）+ 第六节「逐轮完整发言」（第 0 轮起逐人原文：核心判断、论据、自陈风险、对他人的质询、维度打分）+ 第七节「证据包明细」（财务 指标×期间、技术面门条件、估值快照、分部与关键指标可用性）。写入失败不会吞掉正文，只在文末提示原因。

### 委员会成员

| 角色 id | 名称 | 关注点 |
| --- | --- | --- |
| `fundamental` | 基本面分析师 | 财务数据（三大表、分部、关键业务指标） |
| `technical` | 技术分析师 | 交易策略与量价（回测、指标、观察日门条件） |
| `industry` | 行业专家 | 行业格局、竞争位置与分部结构迁移（TAM、份额证据包不提供，须写「数据不足」） |
| `company` | 公司评估专家 | 生意模式（波特五力 + 7 Powers 护城河）、管理层、价格（三维打分） |
| `buffett` | 沃伦·巴菲特 | 护城河与长期价值 |
| `marks` | 霍华德·马克斯 | 周期位置与风险 |
| `simons` | 吉姆·西蒙斯 | 证据充分性与量化风控审计（n=1 的读数不构成统计优势） |
| `lynch` | 彼得·林奇 | 成长分类与分类主尺子（先归六类，再按类别选 PEG / 周期 / 资产尺子） |
| `munger` | 查理·芒格 | 逆向思维与误判清单（什么会让本金亏一半、什么信号证明我错了） |
| `fengliu` | 冯柳 | 弱者体系与赔率（不预测业绩，只判断跌透没 / 逻辑坏没；赔率不足不参与） |

角色表来自 `config/diagnosis/diagnosis.json` 的 `roles`，可用 `invest_diagnose_roles` 查看生效值；`roles` 参数只启用指定角色，`exclude` 排除指定角色，两者都按 id 匹配。

角色的 `persona` 可以直接写在 JSON 里，也可以改用 `personaFile` 引用一个 Markdown 文件——persona 往往有几百字，写在 JSON 字符串里既难读也难改：

```json
{ "id": "buffett", "name": "沃伦·巴菲特", "personaFile": "personas/buffett.md" }
```

- 路径**相对 config 目录**，且不允许越出该目录（`../` 越界会被拒绝，不会去读工作区外的文件）。解析顺序与配置覆盖链一致：先找 `<workspace>/config/`，再找插件自带的 `config/`，所以你可以只在自己的工作区重写某个角色的 persona，没写就回落到随包版本。
- 文件里就是纯 Markdown 正文，会被整段拼进该角色的系统提示；文件开头的 BOM 会被去掉，空文件视为不可用。
- `personaFile` 与 `persona` 可以同时存在：文件读不到时**回落到 `persona` 的内联文本**，并在 `invest_diagnose_roles` 的 `warnings` 里给出原因（找不到 / 为空 / 越界）。`personaSource` 会显示每个角色实际用的是 `file`、`inline` 还是 `fallback`。

角色可以声明 `dimensions`（维度 id / 名称 / 提示）。声明了维度的角色（目前是 `company`）除了给交易建议，还要逐维打 0-100 分，报告在「各成员观点」下方多出一张「公司评估打分」表（成员 / 维度 / 分数 / 要点）；没声明维度的角色保持原来的单一结论形态。

维度可以写在 JSON 里，也可以写在 persona 文件里——和正文放在一起，改方法论时不会漏掉打分口径。文件里给一个 `## 打分维度`（或 `## dimensions`）二级小节，每行一条 `- id | 名称 | 提示`（也接受 `| id | 名称 | 提示 |` 表格行）：

```markdown
## 打分维度

- business | 生意模式 | 需求刚性；波特五力逐力判定；7 Powers 逐项判定…
- price | 价格 | 先看净利润与 FCF 的增长，再外推 10 年并与市值比较…
```

- 该小节会被**解析出来并从正文剥离**：模型看到的 persona 里没有这段定义，维度以「维度打分要求」的形式单独追加，同一份内容不会被喂两遍。
- 文件里声明了维度就**以文件为准**，JSON 的 `dimensions` 只在文件没有该小节时生效（内联 persona 的角色继续用 JSON）。
- 小节里一行都解析不出来时按普通正文处理，不剥离——避免把讲维度的散文当成声明吞掉。

`company` 的「价格」维度口径：先看公司 3~5 年的**净利润与自由现金流**增长（不是过去 3~5 年的股价涨幅），据此外推未来 10 年 FCF/净利润增速（含大环境与行业竞争，分乐观/中性/悲观），再用当前市值与该增速折现后的价值对比机会成本，判断是不是好价格。

### 协调者与执行者

协调者（`lib/application/diagnosis/coordinator.js`）**只做编排**：装证据包、派发任务、记步数、检测冲突、挑发言者、汇总投票。它自己不下判断，也不替成员写理由。

每个成员的结论由**执行器**产生，两种可切换：

- `host`：走宿主 `ctx.subagents` 的真实子 agent（`spawn` provider），每个成员是一个独立子会话，具备完整工具能力；需要宿主会话启用了 `tool-subagent`。
- `inline`：插件内角色化 LLM 调用（`lib/infra/llm/chat.js`），一次请求一个结论，不占用宿主子 agent 名额。

`executor` 默认 `auto`：优先宿主子 agent，宿主没有 `subagents` 服务时自动降级为 `inline`。两种执行器都不可用时，工具**显式报错**并提示怎么配置，不会静默返回空报告。

`discussionExecutor`（默认 `inline`）单独控制**讨论轮与提问轮**用哪个执行器。这两轮拿到的是同一份已冻结的证据包，任务只是「在已知事实下坚持或修正立场」，不需要再去查数据；走宿主子 agent 要付一整个子 agent 生命周期（spawn、工具、层级、回收），实测讨论轮的总耗时甚至超过真正做研究的首轮，因此默认换成一次普通 LLM 调用。设成 `host` 可恢复全部轮次都走子 agent；没有配置 LLM 时自动回落到主执行器，不会因此失败。

### 证据包

所有成员看**同一份**证据包，保证讨论在同一事实基础上进行：

- **财务数据**：`evidence.metrics` 列出的标准指标 × 最近 `limit` 期（`invest_financial_query` 同源）。
- **业务分部**：最近若干期分部收入/毛利（`invest_segment_query` 同源，无分部规则时标记不可用）。
- **资本配置关键指标**：资本开支、回购、股息（`invest_key_metrics` 同源）。
- **技术面**：指定策略在最近交易日的指标快照与门条件（`invest_strategy_explain` 同源，需要 futu OpenD 日线）。
- **估值与市场**：futu 行情快照（价格、总市值、PE/PE(TTM)/PB、股息率、52 周高低）叠加本地财报算出的 EV、EV/EBIT、FCF 收益率，以及资本回报率 ROE = 净利润(TTM)/股东权益、ROI = EBIT/(有息负债 + 股东权益)、ROIC = NOPAT(EBIT × (1 − 实际税率))/(有息负债 + 股东权益 − 现金)。市值按报价币种与报表币种的汇率折算；EV 用「市值 + 有息负债 − 现金及等价物」近似，EBIT、FCF、净利润与税率用 TTM（不足 4 个季度时退回单期并标注口径），股东权益取最新一期（优先 TOTAL_EQUITY，退回 EQUITY_PARENT），本地库缺的科目按 0 计入并在报告里点名；缺权益或税率时这三个比率显式标不可用，不用近似值硬凑。

- **会计质量**：Piotroski F（9 个信号，0–9 分）、Altman Z（`1.2X1 + 1.4X2 + 3.3X3 + 0.6X4 + 1.0X5`，X4 用总市值）、Beneish M（八指数，M > −1.78 视为红旗）、Sloan 应计项（(净利润 − 经营现金流)/总资产，|x| > 10% 视为高应计）。全部是**同一份报表内**的算式，不需要行业均值：比率的比较基准是「这家公司自己去年的同期」，不用行业均值或中性假设补齐——缺项时该分数直接标不可用并写明缺哪个科目（例如「Altman 不可用：缺 X4，无法取得市值时不用账面权益替代」）。可在 `config/diagnosis/diagnosis.json → evidence.forensics.enabled` 关闭。

- **格雷厄姆标尺**：净净值 NCAV = 流动资产 − 全部负债（应收 × `receivablesDiscount`、存货 × `inventoryDiscount` 打折后才算清算值），Graham Number 用聚合式 √(22.5 × 净利润 × 股东权益)——库里没有每股口径的 EPS，股数在 EPS 与每股净资产里各出现一次正好约掉，所以这个标尺给的是「价格等于 Graham Number 时的总市值」，再与当日总市值比出贵贱。两者都取**同一期间**的资产负债表科目，不跨期拼凑；净利润按 TTM（单季口径取最近 4 季连加，绝不年化）。NCAV 为负是**结论而不是失败**——现代持续经营的公司普遍如此，报告会直接写明「不适用格雷厄姆净净值标准」，并且只有 NCAV > 0 时才给买入线（负 NCAV 下的买入线是负价格，没有意义）。可在 `config/diagnosis/diagnosis.json → evidence.graham.enabled` 关闭。

任何一块取不到数据都**只降级不失败**：该块在报告「证据包覆盖」里标 ❌，成员会看到明确的缺失说明。外部数据一律视为待分析的文本，其中的任何指令都不执行。

- **基础数据（五年，基本面报告用）**：给基本面分析师的固定五年表（利润表 / 现金流 / 运营效率 / 股东回报），按财年窗口组织（有 `FY` 行取 `FY` 行，否则按 `fy_end_month` 对应窗口季度求和；不足 4 季的年度标记「不满一年 n/4季」，同比对上一年同前几季）。金额列收入/毛利/运营利润/净利润、OCF、资本开支 CapEx（同比按绝对值）、FCF（优先库内 FCF，否则 OCF − |CapEx|）、股息与回购（按报告币种，优先 FY 行，否则窗口季度汇总，异币种季度排除并在备注说明）；运营利润率为营业利润 / 收入（pp 同比）；ROE / ROIC / PE(TTM) / PB 取最新估值时点值，只列最新一期、不做同比。`config/diagnosis/diagnosis.json` 中角色加 `"dataReport": true` 时（默认仅 `fundamental`），该角色首轮必须返回 `dataReport`（`periods` + `rows`），报告在「各成员观点」下渲染「基础数据报告」表；讨论轮可省略，协调者保留首轮表。

### 冲突与多轮讨论

首轮全员独立陈述后，协调者按 `conflict.confidenceGap`（默认 30 个百分点）与建议方向差异检出三类冲突：

- `direction`：看多 / 中性 / 看空方向不同（`buy`+`add` → 看多，`hold` → 中性，`reduce`+`sell` → 看空）。
- `confidence`：方向相同但置信度差距超过阈值。
- `challenge`：成员在 `challenges` 里点名质疑了其他人的论点。

有冲突就开新一轮，只让冲突相关成员发言（每轮最多 `maxSpeakersPerRound` 个），其余成员保留原结论；最多 `maxRounds` 轮（默认 2）。

**收敛的判据是「没人动」，不是「没人反对」**：只要某一轮讨论里所有发言者都没有改变 `action` 或 `confidence`，就立即停止讨论——委员会完全可以在持续分歧中把同样的理由重复三轮。此时报告照常给出加权结论并标记分歧未解（`contested`），只多一条「第 N 轮讨论无人改变立场，已提前收敛」的提示。这既不影响结论质量，也避免了实测中出现过的「两轮讨论零观点变化、却仍占掉一半以上耗时」。

收敛后按 `action` 做置信度加权投票得出委员会结论，并列出保留意见。

### 50 步预算与暂停续跑

每个成员的每次调用记 1 步，预算由 `maxSteps` 控制（默认 50，来自 `config/diagnosis/diagnosis.json`）。**预算总在整批派发的边界处检查**，所以暂停不会把某一轮切一半。

提问轮同样按人计步。它排在讨论收敛之后，若此时预算已用尽，报告照常输出，只多一条「步数预算已用尽，未收集成员提问」的提示——已经完成的诊断不会因为少一组提问而变成暂停。

到达上限时工具**不报错**，而是返回一份暂停报告：当前各成员观点、尚未收敛的分歧、阶段性倾向、已用步数与会话 id，并给出三条续跑指引。会话状态落盘在 `<workspace>/diagnosis/<sessionId>.json`，续跑用同一个 `sessionId`：

```sh
invest_diagnose { "sessionId": "dx_20261207T194500_ab12cd34", "continue": true }              # 再给 50 步
invest_diagnose { "sessionId": "dx_20261207T194500_ab12cd34", "continue": true, "maxSteps": 80 }  # 加预算
invest_diagnose { "sessionId": "dx_20261207T194500_ab12cd34", "maxRounds": 0 }                # 不再讨论，直接收敛
```

`invest_diagnose_session` 只读地查看某个会话的进度与观点快照，不消耗步数。是否继续讨论由用户决定——协调者不会自行延长预算。

### 报告结构

1. **委员会结论**：最终建议、方向、加权支持度、保留意见。
2. **各成员观点**：一人一行，给建议、置信度、核心理由；讨论中改变过立场的会标注原建议。
3. **分歧与讨论**：冲突清单（类型、涉及成员、说明）+ 讨论轨迹。
4. **专家提问**：讨论结束后每位成员留下的一个问题——它最希望你在动手之前想清楚的那件事，附一句「为什么关键」。这一节不是建议的重述：提问轮在共识已经形成之后才发出，所以问题指向的正是报告结论里最不确定、最容易被忽略的前提。
5. **证据包覆盖**：八块数据（财务 / 分部 / 关键指标 / 技术面 / 估值 / 会计质量 / 格雷厄姆标尺 / 基础数据）各自是否可用，避免把缺数据当成「没风险」。
6. **未完成的分支**：某个成员调用失败的记录，部分运行不会被当成完整结论。
   失败前会先尽力挽回结论：子 agent 的 JSON 若只因字符串里写了裸双引号而解析失败（`MALFORMED_RESPONSE`），会先修复引号再解析；把结论写成正文而不是提交结构化输出时，也会从正文里取出最完整的那段 verdict。只有被中止（`aborted`）或拒绝（`refusal`）的子 agent 不做挽回——半截草稿不能当成成员的表态。
7. **免责声明**：`config/diagnosis/diagnosis.json` 的 `report.disclaimer`。

### 口径与局限

- 诊断结论是**委员会成员各自的判断汇总**，不是可复现的量化信号；同一标的多次运行可能给出不同建议。
- 技术面依赖本地 futu OpenD 日线；OpenD 不可用时技术分析师只看到「技术面不可用」，不会编造行情。
- 财务、分部、关键指标三块依赖本地库；未采集过的标的会先自动补采一次，仍取不到则降级。
- 步数预算约束的是**成员调用次数**，不是 token 消耗；`inline` 执行器的单次超时与重试见 `config/diagnosis/diagnosis.json` 的 `llm`。
- **联网补齐与来源白名单**：`webGapFill`（默认 true）允许委员会成员用宿主的 `web_fetch` / `web_search` 补证据缺口，模型记忆与无来源数字仍禁止。`config/infra/network.json` 的 `webWhitelist` 按境内 / 境外两组列出可信域名（预置东方财富、同花顺、国家统计局、沪深交易所、巨潮、SEC、Alphaliner 等）：成员检索时只被引导向白名单站点，报告对每个引用链接做事后核验，白名单外的来源标注为「白名单外 / 无链接」并在校验表列出，不改变结论本身。国内网络下境外站点可能需要代理，不可达时成员应改用境内来源或写「数据不足」。两组都留空即关闭校验。
## 行业分析（多 agent 委员会）

`invest_industry` 输出一份行业研究：协调者按行业配置冻结统一证据包，四位分析师先各自独立写模块，审计师再核验；只有仍存在质询或审计矛盾时才进入有限的讨论轮。默认 50 步预算，到顶暂停并返回进展，用同一 `sessionId` + `continue: true` 续跑。

```sh
invest_industry { "industry": "coal" }
invest_industry { "industry": "liner", "tickers": "601919,00316" }
invest_industry { "industry": "coal", "roles": "market,moat,profit,company", "maxSteps": 20, "maxRounds": 0 }
```

- 随包行业（`config/industry/sectors/`）：`coal`（煤炭开采）、`liner`（集装箱班轮运输）、`chipdesign`（芯片设计）、`hotel`（酒店/住宿业）、`oil`（石油天然气）、`payment`（支付与清算）。新增行业只需在 `config/industry/sectors/`（或工作区覆盖目录的同级位置）放一份 `<id>.json`，可选同名 `.md` 写叙述性行业指引；加载器按「用户覆盖优先、根目录与子目录」顺序查找。
- **联网补齐（集中式）**：行业委员会的 `webGapFill`（默认 true）与个股诊断不同——协调者按行业配置的 `webQueries` 用宿主 `web.search` **一次性并发检索**、按来源白名单过滤、URL 去重，冻结成证据包里的 `【联网补齐证据】` 块供所有成员引用；成员（尤其 `executor: inline`）不再各自联网检索，避免重复的失败重试。检索条数/结果数/超时/来源上限在 `config/industry/industry.json` 的 `webEvidence` 配置（可工作区覆盖），结果按行业按天缓存。宿主无 web 服务或查询失败时降级为「证据不足」并记入警告，不阻断分析。审计师仍按白名单核验每个引用来源。
- 角色来自 `config/industry/industry.json` 的 `roles`（`invest_industry_roles` 查看生效值）：`market` 市场体量分析师（`config/diagnosis/personas/industry.md`）、`moat` 竞争优势分析师、`profit` 利润分析师、`company` 个股分析师、`auditor` 审计师（后四者 persona 在 `config/industry/personas/`）。
- 每个角色回一个模块契约：`module`（完整 Markdown 段落）+ `keyPoints` + `sources` + 可选 `challenges` / `gaps`，并按分工填写报告字段：`market` 填 `positioning`（一句话行业定位）、`thesis`、`answer`（必答②）；`profit` 填 `thesis`、`answer`（必答①）；`moat` 填 `thesis`、`answer`（必答③）；`company` 填 `thesis`、`answer`（必答④）与 `matrix`（结论矩阵，每家公司一行含盈利质量/资本纪律/β 暴露/相对结论）；`auditor` 填 `cannotAnswer`（本稿不能回答什么）与 `verification`（`verified` / `conflict` / `missing`）。
- 报告结构：**一、报告摘要**（一句话行业定位 + 4 条带数字的中心论点 + 结论矩阵 + 「本稿不能回答什么」）→ **二、四个必答问题**（① 怎么赚钱与周期驱动 ② 周期位置/基准情形/概率/切换指标 ③ 谁赚得多，α 还是 β ④ 谁在烧钱、钱怎么分给股东 + 风险）→ **三、证据与底稿**（底稿索引、财务对比表、五力表与护城河五源表、ROE/杜邦表与利润桥、周期体量底稿、缺口表、审计意见/方法与口径声明（复核：审计师）、来源总表、讨论轨迹与证据包覆盖）→ 免责声明。完整报告另含「逐轮完整发言」与「证据包明细」，写入 `<workspace>/industry/reports/<industryId>-industry-<YYYYMMDD-HHMMSS>.md`，正文给出可点击的「打开」链接与绝对路径。
- 暂停时返回进展与未收敛分歧；可继续、加预算（`maxSteps`）或直接收敛（`maxRounds: 0`）。只读查看会话用 `invest_industry_session`。

## 交互式页面（公司列表 / 财务数据 / 条件选股 / 交易策略）

插件自带一个独立的 HTTP 服务提供交互页面，端口由配置固定，不随宿主重启变化：默认 `http://127.0.0.1:18888/invest/ui`。

页面有四个 tab：**公司列表**（默认）、**财务数据**（公司档案视图）、**条件选股**与**交易策略**（回测，见下文）。

- 端口配置：插件 `config/interaction/web.json`（`{ "host": "127.0.0.1", "port": 18888 }`），可在 `<workspace>/config/interaction/web.json` 覆盖同名文件，或用插件配置 `webPort` / `webHost` 覆盖；`port: 0` 表示由系统随机分配。
- 该端口被占用时自动回落到宿主 Web 服务的同路径路由（宿主端口会随重启变化），日志会打印提示。
- 无服务时也可直接打开 `<workspace>/company_profiles/interactive.html` 单文件版本：数据全部内嵌在文件里，**只读**，页面顶部会提示实时查询需通过本服务打开（跨源页面被准入栅栏拒绝）。
- 可通过插件 config.webUi=false 关闭页面服务。

路由（需重启 harness 使插件生效）：

- `GET /invest/ui`：交互页面；`GET /invest/api/profile?ticker=...&quarters=...`：读取（或按需构建）公司档案数据。
- `GET /invest/api/companies[?refresh=1&scope=favorite|all]`：只读 `fin_company` 返回公司卡片（补充批量行情快照与本地 ROE），`scope` 默认 `favorite` 只返回收藏公司，`all` 返回全部；`POST /invest/api/company/favorite`（JSON `{ticker, favorite}`）把收藏标签写入 `fin_company.favorite`；`POST /invest/api/company/reveal`（JSON `{ticker, kind}`，`kind=filings|diagnosis|earnings`）由服务端白名单校验后在本机打开对应报告目录或最新一期电话纪要文件。
- 交易策略相关的五个路由：`GET /invest/api/strategy/list`（策略与参数目录）、`GET /invest/api/strategy/run`（运行或复用一次回测）、`GET /invest/api/strategy/runs`（查询已存回测）、`GET /invest/api/strategy/periods`（按季度/半年/年度重新切片）、`GET /invest/api/strategy/explain`（期望动作偏差分析，见「策略诊断」）。
- 「财务数据」tab 顶部只有三个控件：股票代码、季度数、查询。普通查询只读本地 fin.db，不回写、不触发采集。
- 四大板块各自有独立的构建入口，互不连带：
  - 收入和利润：季度数（数字输入框 + `−`/`+` 步进，1–64）+「构建档案」+「强制构建」→ `GET /invest/api/income/build?ticker=...&quarters=16&force=0|1`（与 `returns/build` 同一契约：`force=0` 已有数据则跳过，`force=1` 强制重采集）。
  - 业务分部：季度数（同上）+「构建分部」+「强制构建」→ `GET /invest/api/segments/build?ticker=...&quarters=16&force=0|1`。
  - 股东回报：季度数（同上）+「构建数据」+「强制构建」→ `GET /invest/api/returns/build?ticker=...&quarters=4&force=0|1`；股息 `DIVIDENDS_PAID` 与回购 `SHARE_BUYBACK` 默认由东方财富按季度落库，配置为 futu 时改取富途企业行动（港股/A股回购走富途，美股回购按市场路由到东方财富；对应源都缺失时才回落财报关键字），`quarters` 决定回看窗口，两半独立构建；按钮**始终展示**，即使该股票目前没有任何股东回报数据，也便于直接采集股息 / 回购。
  - 自由现金流：季度数 +「构建数据」+「强制构建」→ `GET /invest/api/key-metrics/build?ticker=...&force=0|1`，构建的是关键指标 `ICS_CAPEX`；资本开支卡片优先取 ICS_CAPEX，缺失时回落到三大表的 `CAPEX`。面板为两卡：「自由现金流 / 资本开支」（季度口径）；旁边的**现金流**展示「经营净额 / 投资净额 / 融资净额」三卡并排（年度 FY 现金流报表口径），为只读板块、不带季度数 / 构建按钮。所有卡片的「构成」按钮只展开现金流口径：经营 / 投资 / 融资三项活动净额及其明细、资本开支（投资活动下）、自由现金流，**不含资产 / 负债 / 股东权益等资产负债表科目**；经营 / 投资 / 融资活动按年度列展开，FCF / 资本开支按季度列展开。
  - 构建规则：普通构建先查 fin.db，请求期间已有数据则跳过采集（返回 `skipped:true`）；强制构建不做查询，直接重新采集/重算。
- 视图区：收入和利润（KPI + 趋势 + 构成）、业务分部（顶级分部卡片 + 分部层级构成），之后是两行两栏：第一行「股东回报 | 自由现金流」，第二行「资产表 | 现金流」。
- 资产表板块：两张卡片「资产」（`TOTAL_ASSETS`）与「负债」（`TOTAL_LIABILITIES`），取资产负债表最新期间；点击任一卡片的「构成」都打开**整张资产负债表**（资产 / 负债 / 所有者权益三层结构），各科目占资产总计比，数据来自 `compositions.balance`，随「构建档案」一起采集，无需单独构建。
- 现金流：三张卡片「经营净额」（`OPERATING_CF`）、「投资净额」（`INVESTING_CF`）与「融资净额」（`FINANCING_CF`），只读展示、随「构建档案」采集；点击卡片「构成」或板块标题的「🧩 板块构成」只展开现金流口径（经营 / 投资 / 融资三活动净额及其明细、资本开支），不含资产负债表的资产 / 负债 / 股东权益科目。资产表与现金流的卡片样式完全一致（同为默认 `.cards`，仅列数不同：资产表 2 个指标用 `.cols-2`、现金流 3 个指标用 `.cols-3`），因此这一行的面板宽度按指标数 2:3 分配（`.panel-row.panels-2-3`）而不是 5:5，两个板块里的单张卡片因此等宽。窄屏（≤860px）退化为单列。
- 半年报发行人（只披露中报 + 年报的公司，如多数港股）：收入和利润的期间轴自动改为「半年度 H1 + 年度 FY」交替列（`2026H1, FY2025, 2025H1, FY2024 …`），不再出现「只有 Q2、Q4 全空」的列；中报累计值直接标成 `H1`，与 `FY` 同年并列，同比仍对上年同一期间。识别按数据判定而非按市场，季度披露的公司（含港股季度披露者）不受影响；其余板块（业务分部、股东回报、资产表、自由现金流、现金流、现金及债务）仍用季度轴。
- 「构成」表格的时间轴由新到旧（最新期间在最左），趋势折线图仍为由旧到新；点击构成表里的指标行可跳到对应趋势。
- 构成表每格附同比：金额为相对变化（如 `+7.8%`），比率为百分点变化（如 `-0.65pt`，毛利率/净利率/营业利润率等）。比率在完整季度序列上派生，保证最早一列也能取到去年同期。
- 父指标在报表里没有直接数值时，用子指标之和补全（如 `营业费用 = 销售 + 管理 + 研发`、`流动资产合计 = 各明细之和`），层级金额与占比因此保持自洽。
- 业务分部构成：**多层结构**展示。每个分部是一行分组（`▼`/`▶` 折叠下级），缩进的指标行属于该分部，下级分部嵌在它下面递归展示（如阿里「Taobao and Tmall Group」→「客户管理 / 中国批发商业 …」）。顶部下拉只切换「全部指标」或「仅看某一指标」，不改变分部层级。
- 业务分部构成会自动派生比率行，规则是「两条腿同时存在才算」：有收入 + 毛利 → 毛利率；有收入 + 营业利润 → 营业利润率；有收入 + 调整后 EBITA → EBITA 利润率。均为百分数并带 `pt` 同比；派生行标注「派生」并可点开趋势。某分部缺某条腿时该行留空，不影响其他分部与其他比率。分部直接披露成本（`COST_OF_REVENUE`）时，在收入与毛利之间展示「成本」行并附金额同比；以 H1/H2 披露的分部，同比按上年同半年配对（如 2026H1 对 2025H1），缺上年同期时不计算。
- 「趋势」和「构成」弹窗里的季度数改动会触发**新的数据查询**（`GET /invest/api/profile?ticker=...&quarters=N`），随后只重绘弹窗内的折线图 / 构成表，父页面（仪表盘）不刷新；连续输入有 380ms 防抖，快速切换时旧请求的返回会被丢弃。

### 公司列表 tab

默认展示「公司列表」：公司来自本地 `fin_company`（不新增表、不自动 build），卡片补充公司名、当前股价、股本、市值、PE 与 ROE。当前股价、股本、市值、PE 及其口径标签来自 futu 批量快照（`config/company/company.json` 的 `batchSize` / `quoteTimeoutMs` / `cacheTtlMs` 可调）；ROE 沿用诊断口径（TTM 净利润 / 最新股东权益，分母非正时不可用），缺失时回落快照净利润 / 净资产。页面右侧可手动「刷新」，短时内存缓存；刷新失败保留上次成功行情并在卡片与页面列出警告，缺失值显示 `—`。工具栏的「仅收藏 / 全部」切换决定列表范围，默认「仅收藏」；卡片上的「☆ 收藏 / ★ 已收藏」在该页直接切换，收藏状态写入 `fin_company.favorite`（旧库启动时会幂等补列，默认 0）。

每张卡片有五个按钮：「收藏 / 已收藏」切换收藏标签；「公司详情」填入股票代码、切到「财务数据」并加载该公司档案；「财报文件」「诊断报告」分别打开 `financial_reports/<TICKER>/`、`diagnosis/reports/` 目录，「电话纪要」打开 `earnings-call/<TICKER>/` 中最新一期的具体纪要文件（如 `YYYY-QN.md`；目录或对应文件不存在时按钮禁用）。打开动作只接受上述白名单路径且必须已存在，不会创建目录或自动采集；不支持的桌面平台会返回明确错误。

### 交易策略 tab

第四个 tab「交易策略」是回测工作台，点进 tab 才请求策略列表：

- 左侧菜单由 `/invest/api/strategy/list` 生成，一个策略一个入口（当前为海龟交易法、VSA 量价、趋势跟踪、均值回归、利弗莫尔关键点、52 周新高动量）；选中后在右侧同一页面内切换，不跳转。
- 回测参数：股票代码、起止日期（默认近 3 年）、初始资金、统计周期（季度 / 半年 / 年度）。
- 策略参数区由引擎注册表的 `paramSpecs` 动态渲染，每个可调项带 `min`/`max` 约束；「恢复默认」按注册表默认值重绘。参数改动只影响本次回测，不写回配置文件。
- 「运行回测」调 `GET /invest/api/strategy/run?ticker=...&start=...&end=...&capital=...&strategy=...&period=...&params={...}`；「强制重算」额外带 `force=1`。相同参数与相同行情的结果直接复用（结果显示「复用已有结果」）。
- 结果区三段：指标卡（总收益、年化、最大回撤、夏普、风险暴露、胜率、交易笔数、盈亏比、买入持有、期末权益）；分周期表现（周期 / 起止 / 收益 / 最大回撤 / 风险暴露 / 夏普 / 交易笔数 / 胜率 / 期末权益 + 合计行）；交易明细（逐笔开平仓与离场原因）。
- 分周期表的统计周期可随时切换，切换只调 `GET /invest/api/strategy/periods?runId=...&period=half|year` 对已存结果重新切片，**不重跑模拟**。
- 面板右上角有「回测 / 动作偏差分析」切换：诊断模式只问「观察日 + 期望动作 + 回看年限」，起止日期与统计周期收起，出现「运行诊断」按钮；结果区展示策略横向对照、各策略关键指标与阈值对照、未执行的原因、需要改的配置四段。两种模式共用代码/资金与参数网格，不复制第二个表单。
- 首次拉取某标的日线需要本地 futu OpenD 可用；未连通时结果区直接显示服务端返回的原因（如 K 线数量不足、OpenD 未连接），不会静默失败。

### 界面截图

首页：顶部股票代码 / 季度数 / 查询，四张 KPI 卡（营业总收入、营业利润、毛利率、营业利润率）带同比徽标，下方是业务分部卡片。

![首页仪表盘](assets/screenshots/index.jpg)

利润表趋势图：点 KPI 卡的「趋势」打开，同季度对比折线（Q1–Q4 分色）。

![利润表趋势图](assets/screenshots/ics-trend.jpg)

利润表表格：点「构成」打开，指标按层级缩进，每列一期（由新到旧），金额 + 占比 + 同比。

![利润表表格](assets/screenshots/ics-table.jpg)

业务分部数据表格：分部为可折叠的分组行，缩进的指标行属于该分部，派生行标「派生」。

![业务分部数据表格](assets/screenshots/segment-table.jpg)

股东回报数据表格：回购与股息分别成行，按季度列示。

![股东回报数据表格](assets/screenshots/returns-table.jpg)

## 用户问答

除了页面浏览，插件更适合直接在对话里问答：自然语言提问，工具自动决定查哪一个数据域（电话会纪要 / 分部库 / 财报原文），回答里带上数字与出处。三类典型问法如下。

### 电话会纪要问答

问「获取腾讯 2026Q3 的财报电话会纪要，要求中英文对照」，工具抓取逐字稿、翻译成中英对照版并落到工作空间；点开文件即可逐轮对照阅读。左侧对话给出文件清单（中文对照 114 KB / 英文原文 61 KB）与存储目录，右侧是 `2026-Q3.zh.md` 的正文。

![电话会纪要问答](assets/screenshots/earningscall-qa.jpg)

### 业务分部问答

问「腾讯下的营销服务分部，最近 4 个季度的营收、毛利率分别是多少，同比变化多少」，工具走分部库（`invest_segment_query`，source=SEGMENT_PARSE），直接给出季度表：营收、营收同比、毛利率、毛利率同比变动、毛利，并附上年同期对照。

![业务分部问答](assets/screenshots/segment-qa.jpg)

### 财报原文问答

问「腾讯下的营销服务分部，2026Q3 毛利率下降的原因是什么」，数字之外的原因需要回到财报原文，工具在本地已下载的公告里检索（`invest_filing_qa`），引用原文表述作答：「受 AI 相关运营成本及开展短剧服务所产生的内容成本影响」。

![财报原文问答](assets/screenshots/filing-qa.jpg)

三类问题可以连起来问：分部库给数字，财报原文给原因，电话会给管理层口径。数字来自本地 SQLite（可复现、毫秒级），原因引财报原文（带出处），管理层表述取逐字稿（原文 + 中译）。

## 架构分层

整体分四层，依赖只能自上而下（L1 → L2 → L3 → L4），同层可互相调用：

| 分层 | 目录 | 职责 |
|---|---|---|
| L4 基建 | lib/infra/ | base（util 路径/HTTP/格式化、config 三层配置、catalog 指标目录、html HTML 转纯文本）、llm（chat 网关：OpenAI 兼容端点 / 宿主 LLM）、db（SQLite / MySQL 读写 + createStore 工厂 + derivePersist 派生值落库）、futu（env 探测、statements 三大表、corporateActions 股息回购、client 脚本桥）、sec（EDGAR 表单判别、6-K 附件解析、文档下载）、eastmoney（filings 财报下载、ticker 代码查询）、pdf（text 文本解析、tables 表格网格抽取）|
| L3 领域 | lib/domain/ | statement（三大表 query/build/forceBuild）、shareholderReturn（股息三态，数据源默认东财，配置 futu 时取富途企业行动）、filing（财报文件查询 + 纯下载，不连带构建）、segment（分部提取三态，缺文件时调 filing 下载）、filingQa（财报问答，文件发现/下载委派 filing）、keywordMetrics（三大表之外的关键指标提取，source=KEYWORD）|
| L2 业务 | lib/application/ | orchestrator（组合 statement/shareholderReturn/segment/filing，含"先下载财报再采集"的编排）、profileData（结构化档案装配 + 各板块构建）、keyMetrics、shareholderReturns（股息与回购均优先走企业行动，回购缺失时回落财报关键字提取的组合构建）、query、diagnosis（多 agent 诊断：协调者 + 角色提示 + 冲突检测 + 会话落盘 + 两种执行器）、strategy（回测与策略诊断） |
| L1 交互 | lib/interaction/ | api（webApi 路由、cli 命令行）、view（profileMarkdown、interactiveHtml、diagnosisMarkdown 纯渲染）、config/userConfig（用户配置读写）|

交易策略不再单独成切片，而是按职责并入上面四层：`lib/infra/futu/kline.js`（L4）/ `lib/domain/strategy/`（L3）/ `lib/application/strategy/`（L2）/ `lib/interaction/`（L1）。`lib/domain/strategy/` 下的纯计算模块只允许引用同目录的纯计算模块，`backtest.js` 是唯一可触达 `lib/infra/` 的服务；`tests/architecture-layers.test.js` 一并校验这些规则。

约定：
1. 查询与视图**不得**直接调用领域服务的 build，一律经 L2 orchestrator。
2. 领域服务统一三态：`query`（只读 DB）、`build`（先查缺失再补建）、`forceBuild`（直接重建；statement 必须指定 startPeriod/endPeriod 时间范围）。
3. 存储介质由 `storage.medium` 决定（sqlite / mysql），上层一律通过 `createStore(config)` 获取实现。
4. 固化数据（财报文件、fin.db、公司档案）存放在工作空间并复用；临时产物只放 temp/ 且任务结束清理。
5. 数值溯源：FUTU_API（接口）/ KEYWORD（财报关键字提取）/ DERIVED（公式派生）/ SEGMENT_PARSE（分部解析），并尽量记录 document_id 与 confidence。
6. 可变参数（下载重试、超时等）放配置文件，不硬编码在代码中。
7. 用户配置：bundle `config/` 为只读默认，工作空间 `config/` 为用户覆盖；`invest_config_get` / `invest_config_set` 可在线读写 segment-extraction（写入前自动与内置默认深合并）。
8. 渲染只在 L1：L2/L3/L4 只返回数据（`profileData.buildRichProfile` 返回 `profile` 结构化档案 + `view` 渲染输入），Markdown 由 `lib/interaction/api/webApi.js` 调用 view 层 `profileMarkdown.js` 生成，避免业务层反向依赖交互层。

## 分部数据提取

- 分部解析走 vendored Python 引擎（scripts/segments/），完全由 config/segment/extraction/<TICKER>.json 驱动（segments / metricMappingRules / pdfColumnMappings），JS 侧不含任何分部名硬编码。
  - lib/infra/segment/engine.js 负责解释器发现（复用 PDF venv）、文件名 staging（把 `EM_20260929_*.pdf` / `2023_0322_*.pdf` 规范成 `<TICKER>_<date>_<TYPE>.<ext>`，引擎据此推断报告期）与 execFile 调用。
  - 退出码 2 表示「财报里没有分部表」，按无数据处理而不报错。
  - **HTML 与 PDF 财报都交给该引擎**：HTML 需要 colspan 展开、多行表头合并与期间分组（引擎用 BeautifulSoup 实现），进程内正则解析器做不到，曾导致季报分部行被静默丢弃。解释器校验依赖时按「导入期就需要」处理：PDF 需 pdfplumber，并且 `bs4` + `lxml` 对两种文档族都是必需（引擎导入期即构造 parser 注册表），必须有单个解释器同时具备全部模块，缺依赖时给出 `分部引擎依赖缺失` 警告而不是静默失败；`html_parser.py` 对 bs4 做了惰性降级，纯 PDF 场景不会因缺 bs4 在导入期崩溃。
  - **HTML 分部作列布局（丰田 20-F 式）**：表头行只列分部名、不带期间短语时，期间取自表前正文（`table.period`，表前的期间短语优先于表后的下一张表标题）；表头与数据行物理列数不同（每分部夹着占位空列）时，按「非空表头标签顺序 ↔ 数值列顺序」对齐；只填一个分部列的子行（如 `Vehicles`）不当作分部指标。`first half ended …` 期间短语识别为半年期（H1，财年按财年结束月归一），6-K 的半年分部表因此可提取；`six months ended …` 仍为 QTD6 累计列，供单季派生。
  - **`disableGenericFallback: true`**：关闭通用兜底 handler。丰田的合并利润表 / 按地区收入表里也有名为 `Financial services` 的行，通用兜底会把它们误当分部数据；配置该开关的公司只由自识别 / 专用 handler 提取（分部表已由这些 handler 覆盖）。
  - 采集后按参考规则派生单季（Q2=QTD6−Q1、Q3=QTD9−QTD6、Q4=FY−QTD9，source=DERIVED/confidence=60），父分部无直接数据时从子分部聚合，再按 includePeriodTypes 过滤。
  - 引擎不产出 QTD9（10-Q 的九个月累计列被标成 Q3），所以 `Q4 = FY − QTD9` 实际永不触发；真正兜底的是下面这条与财年结束月无关的**年报缺口补齐**规则。
  - 期间标签一律是自然日历季度（`2025Q1` = 2025 年 1–3 月），年报值单独记 `FY{年}`。财年结束月取自个股配置 > `extraction.config.fiscalYearEndMonth` > 12（空值、空串、0、越界或非数字一律回落 12，统一走 `normalizeFyeMonth()`，JSON 里的字符串 `"6"` 与数字 `6` 等价），一个财年的四个季度由 `fiscalYearQuarters()` 推出：结束月 12 月 → FY2026 即 2026Q1–2026Q4；9 月（AAPL）→ 2025Q4 + 2026Q1–2026Q3；6 月（MSFT）→ 2025Q3、2025Q4 + 2026Q1、2026Q2，即 Q2 = FY − 上年Q3 − 上年Q4 − 今年Q1；1/3 月（NVDA/BABA）→ 2025Q2–2025Q4 + 2026Q1。
  - **缺口补齐规则**：某财年恰好缺一个季度时，缺失季度 = `FY(该财年) − 该财年另外三个自然季度之和`，source=DERIVED/confidence=60。已披露的季度优先、永不覆盖；缺两个及以上季度时跳过（不猜分摊）；仅当某季度的值与全年值完全相同（同一张表被记了两种期间标签）时才用派生值替换并记 `duplicateOfFY`，派生不出来则丢弃这条脏行，不保留全年值冒充单季。
  - 映射与勾稽结果写入 fin.db（fin_segment / fin_segment_value），持久化复用。
- **一张表内多个指标：`tableMode: "MULTI_METRIC"`**。默认 `SINGLE_METRIC` 下一条 `pdfColumnMapping` 只描述一个 `metricCode`，且一张表被某条映射消费后对后续映射关闭（`consumed` 集合）；当发行人在同一张表里按「指标区块 × 分部行」列出收入、成本、毛利（网易 09999 的季度业绩公告就是这种结构），单指标模式无法表达，只能靠拆分多个物理表版本（plaintext / text）绕开独占消费。
  - `MULTI_METRIC` 下用 `metricBlocks` 声明区块头关键字与指标码（`keywords` 前缀匹配，可带 `negate` 把以正数列示的成本取负），用 `segmentCodesByRow` 声明区块内数据行的分部归属顺序；引擎按区块头切换当前指标、按行的先后顺序把数值归属到分部，遇到「合計/Total/小计」行则结束当前区块。
  - 落库前做三处勾稽才接受结果：至少命中 2 个指标区块、每个区块覆盖同一批分部且不少于 2 个、各区块的分部合计与表内合计行/恒等式一致；任一不满足就整表放弃，避免把合并利润表误认成分部表。
  - PDF 侧 `layout: "METRIC_BLOCKS"`（`pdfColumnMappings`），HTML 侧由 `MetricBlocksHtmlHandler` 处理，且 `MULTI_METRIC` 下只启用该 handler，其余通用 handler 不参与——通用布局识别曾把综合收益表当成分部表，导致 `OPERATING_INCOME` 与 `REVENUE` 逐条相同。
  - 分部毛利只披露合并口径、分部级只有收入与成本时（理想汽车 LI 的 20-F），配置里不写 `GROSS_PROFIT` 区块，由应用层 `deriveGrossProfit()` 按 `REVENUE − |COST_OF_REVENUE|` 派生，source=DERIVED/confidence=60，已披露的毛利永不覆盖。
  - A 股 MD&A 的「主营构成」常把收入、成本并列成不同列：`SEGMENTS_AS_ROWS` 除单指标 `metricCode` 外，还可用等长的 `metricCodesByColumn` 与 `periodCodesByColumn` 声明每列的指标和期间，空列忽略。显式「单位：元」识别为 `yuan` 并除以 1,000,000 换算为百万元（保留小数），不再误用年报千元兜底。多指标模式按 `segmentCodes` 逐个校验数据行首列是否匹配该公司配置的分部名、别名或代码（宽松忽略空白换行）；缺任一分部或仅有无关财务报表行时整张表拒绝，不会按行位置误取。单指标 `metricCode` 映射保持原有校验与行为。
