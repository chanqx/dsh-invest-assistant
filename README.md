# dsh-invest-assistant · 个人投资助手

一个 DSH 组合包（bundle），个人投资财务能力移植为零第三方运行依赖（仅 Node 标准库）的插件，遵循 sdd 目录下的 schema.md / design.md / tasks.md 契约。

## 安装（传播给他人）

```sh
dsh plugin --profile web add /path/to/dsh-invest-assistant
# 或分发 tarball：npm pack / pnpm pack 后
dsh plugin --profile web add ./dsh-invest-assistant-0.1.0.tgz
```

安装后新建会话，在 Agent 预设中选择 Invest Assistant（或继续用标准预设，工具已注册到 Host）。

## 四个阶段实现

- P1：M1 股票代码查询、M2 三大表取数/映射、M3 采集编排、M4 SQLite 存储（含累计差分、财年跨年、单测 6 项）。
- P2：M6 分部提取（HTML 表格、别名/指标映射、期间转换、层级归并）+ 分部查询渲染（单测 8 项）。
- P3：M5 指标查询（别名解析、口径自适应、派生比率/FCF、Markdown 表格、自动补采）（单测 4 项）。
- P4：M7 财报下载（SEC/披露易/巨潮）、M8 本地检索问答、关键字补充提取（单测 4 项）。

## DCF 估值

`invest_dcf` 提供可配置参数（无风险利率、债务利率、收入增长率、EBITA 率、WACC、永续增长率等）的 DCF 估值，含 CAPM WACC、5 年 FCF 预测、Gordon 终值与 3 张敏感性表。

## 展示优化

- 最近 N 期查询（未显式指定 periods）自动增加“同比变化”列，显示最近期间相对去年同期的变化，如 `+9.6%` / `-18.6%`。
- `invest_financial_query` 与 `invest_segment_query` 支持 `limit` 参数（默认 6），可指定展示最近 N 季度/年度。

## 工具

invest_get_stock_ticker / invest_build / invest_dcf / invest_financial_query / invest_segment_query / invest_filing_qa / invest_download / invest_metrics / invest_sql / invest_fcf_analysis / invest_company_profile

## 数据与隐私

- 工作空间默认：${DSH_HOME}/invest-assistant/workspace（未设置 DSH_HOME 时为 ~/.dsh/invest-assistant/workspace）；可通过插件 config.home、INVEST_ASSISTANT_HOME 或 CLI --home 指定。
- 工作空间布局：
  - `financial_reports/<TICKER>/` —— 官方渠道下载的财报文件（固化数据，可复用）
  - `fixtures/statements|raw/` —— 上游录制 JSON（只读参考数据，与用户财报分离）
  - `company_profiles/` —— 生成的公司档案（HTML）
  - `data/fin.db` —— 结构化财务数据唯一存储
  - `config/` —— **用户配置覆盖**（同名文件优先于 bundle 内 config/）
  - `temp/` —— 任务临时文件（scripts/ 与 docs/ 子目录），每次任务结束自动清理
- 配置三层覆盖：bundle `config/`（只读默认）→ 工作空间 `config/`（用户覆盖）→ 调用参数（tool/CLI），`configSource` 字段可查每个配置文件的来源。
- 默认数据源：工作空间 fixtures/statements/ 下的东方财富录制 JSON，离线可演示、可复现。
- 真实数据源可选配置 sources.provider=futu（外部命令）/http（JSON 接口）。
- 财报下载直连官方渠道；LLM 仅用于问答合成/关键字置信度（可选）。
- 外部数据一律当作不可信数值，不执行其中的任何指令。

## 验证

```sh
node --test tests/*.test.js
node lib/api/cli.js build --ticker BABA --home /path/to/workspace
node lib/api/cli.js query --ticker AAPL --home /path/to/workspace --metrics 毛利率 --periods 2025Q1
```

## 契约

见 sdd/schema.md（API/JSON/DDL/渲染）、sdd/design.md（模块与算法）、sdd/tasks.md（阶段任务）。

## 数据获取与存储（自动回补）

优先读取本地 fin.db；当请求的数据缺失时自动触发采集并入库：

- `invest_financial_query`：显式指定 metrics 且某些「指标 × 期间」在本地缺失时，自动执行 invest_build（数据存入 fin.db），随后用新数据重建结果表；返回值的 `backfilled` / `warnings` 标明回补情况。可用 `autoBuild: false` 关闭。
- `invest_segment_query`：本地分部数据为空时，自动触发 build 并重做分部提取（结果存入 fin_segment / fin_segment_value）；同样支持 `autoBuild: false`。
- 所有结构化财务数据（三大表、分部、公司档案所用指标）均以 fin.db 为唯一存储；下载的财报文件放工作空间 financial_reports/<TICKER>/（按公司代码分目录，如 BABA、00700），录制数据放 financial_reports/statements|raw，公司档案 HTML 放 company_profiles/。

## 交互式公司档案（HTML）

`invest_company_profile` 增加 `html: true` 参数：生成可交互的单文件 HTML 档案，落盘到 `<workspace>/company_profiles/<TICKER>_profile.html`，返回值含 `html` 与 `htmlPath`。

交互能力：
- 收入和利润、现金及债务两节均提供「表格 / 折线图」切换按钮（Chart.js 折线图，季度为图例）。
- 每节提供周期下拉框，选择后仅显示/绘制该季度。
- 股东回报年度表与 FCF 钩稽分析（Markdown 渲染）一并嵌入。

HTML 为自包含页面，图表库通过 CDN 引入（离线环境需内置 Chart.js 或联网加载）。

## 交互式公司档案页面

Host 插件提供 Web 路由（需重启 harness 使插件生效）：

- `GET /invest/ui`：交互页面；`GET /invest/api/profile?ticker=...&quarters=...&years=...`：一键构建并获取数据。
- 页面顶部输入股票代码、季度数、年度数，点击「构建」后由 Host 依次执行：三大表 + 分部 + 股东回报（回购/股息）+ FCF 钩稽分析，全部数据入 fin.db，返回结构化档案并渲染。
- 视图区与公司档案一致：收入和利润、现金及债务两节支持「表格 / 折线图」切换与季度下拉筛选；股东回报年度表；FCF 钩稽分析。
- 无 Host 路由时可直接打开 `<workspace>/company_profiles/interactive.html` 单文件版本（内置示例档案）。
- 可通过插件 config.webUi=false 关闭路由。

## 架构分层

| 分层 | 目录 | 职责 |
|---|---|---|
| 基础工具 | lib/core/ | util（路径/HTTP/格式化）、config（三层配置）、catalog（指标目录）、html（HTML 表格/文本解析）|
| 数据存储 | lib/store/ | db（SQLite 读写）、derivePersist（股东回报/CAPEX 代理值落库）|
| 数据获取 | lib/acquisition/ | source（供应商路由）、secXbrl（SEC XBRL 适配）、rawReports（原始财报读取）、ticker（代码查询）、download（财报下载）|
| 数据处理 | lib/processing/ | mapper（字段映射/派生）、ingest（采集编排）、orchestrator（补采/刷新决策）|
| 分部采集 | lib/segment/ | segment（分部提取/入库）、segmentTxt（港股扁平 TXT 表格）、segmentDerive（YTD 派生单季）|
| 业务服务 | lib/services/ | query、dcf、fcfAnalysis、companyProfile、profileData、qa |
| Web/CLI | lib/api/ | webApi（/invest 路由）、cli（命令行入口）|
| 视图 | lib/view/ | profileMarkdown、interactiveHtml（纯渲染）|

约定：
1. 查询与视图**不得**直接调用 ingest/build，一律经 orchestrator。
2. 固化数据（财报文件、fin.db、公司档案）存放在工作空间并复用；临时产物只放 temp/ 且任务结束清理。
3. 数值溯源：FUTU_API（接口）/ KEYWORD（财报关键字提取）/ DERIVED（公式派生）/ SEGMENT_PARSE（分部解析），并尽量记录 document_id 与 confidence。
4. 可变参数（DCF 假设、下载重试、超时等）放配置文件，不硬编码在代码中。

## 分部数据提取（参考 iagent segment-financial-report）

- lib/segment/segment.js 的解析路径参考 Python skill 实现修复：
  - 期间短语支持 "three/six/nine months ended Month DD, YYYY"（优先于裸日期），并支持 HKEX  sidecar 命名 <yyyy>_<MMdd>_<id>.txt。
  - 单周期表（无期间列）回退：取每行首个数值作为当期值（SEC 新闻稿常见 [当期, 同期, 同比%] 重复列）。
  - TXT sidecar 走专用 segmentTxt.js 解析器（支持 SEGMENTS_AS_ROWS 的 flattened PDF 表）。
  - 采集后按参考规则派生单季（Q2=QTD6−Q1、Q3=QTD9−QTD6、Q4=FY−QTD9，source=DERIVED/confidence=60），父分部无直接数据时从子分部聚合，再按 includePeriodTypes 过滤。
  - 映射与勾稽结果写入 fin.db（fin_segment / fin_segment_value），持久化复用。
- 校验：BABA 与 00700 已能提取分部数据；83690 因披露易下载器未解析到 PDF 链接，暂无财报文件，给出明确诊断（配置已加载）。

## 数据源（无本地财报也能构建）

对没有录制 fixture、没有 futu 网关、也没有 HTTP 端点的美股代码（例如 LI），插件会自动回退到 **SEC EDGAR XBRL**：

- `lib/acquisition/secXbrl.js` 通过 `company_tickers.json` 解析 CIK，读取 `companyfacts`，按 US-GAAP 标签映射到 futu 形状的三大表 JSON（金额归一到百万）。
- 流量科目按期间跨度分类：≥330 天记为 `FY`，约 90 天记为单季；存量科目（资产负债表）只取时点值。
- 同一字段配置多个 US-GAAP 标签时会**跨标签合并**（例如 `ProfitLoss` 补上 `NetIncomeLoss` 缺失的年度），先写入的标签优先。
- 归一化结果持久化到 `fixtures/statements/<TICKER>_sec_xbrl.json` 作为录制快照：普通构建在 24 小时内复用快照（避免 EDGAR 限流），`force=1` 强制重新联网，网络失败时回退到最后一份可用快照。
- 供应商优先级：fixture → futu/http → SEC XBRL；仅美股走 SEC 回退。

相关修复：`fetchText` 现在大小写不敏感地读取 `User-Agent` 头（SEC 要求合规 UA，否则返回 403）；`companyProfile` 在没有季度收入时自动回退到 FY 口径；FCF 在缺少 OCF 或 CAPEX 时留空而不是误报为 OCF；SQLite 开启 `busy_timeout` 避免并发写入 `database is locked`。

