# Invest Assistant — 个人投资助手

使用本技能前，先确认 DSH 已加载 dsh-invest-assistant 组合包。所有能力通过 invest_* 工具提供。

## 工具

| 工具 | 用途 |
| --- | --- |
| invest_get_stock_ticker | 公司名/代码 → 候选股票（交易所、市场、财报类型、监管机构） |
| invest_build | 采集三大表 N 期数据，归一化入库（幂等；默认只补本地缺失的期间，force=true 时用 startPeriod/endPeriod 限定强制重建范围） |
| invest_financial_query | 分层指标 × 期间表格；支持别名、派生比率、FCF、口径 |
| invest_segment_query | 分部 × 指标 × 期间表格。显式 periods 或 trailing quarters/limit 缺失时自动发现并下载对应财报，增量合并，不删窗口外正确旧数据；force=true 才全量重建。仅 H1/H2 披露的公司不强制季度；autoBuild=false 只读本地 |
| invest_generate_segment_config | 输入 ticker，读取其财报自动生成 `config/segment/extraction/<TICKER>.json` 分部提取配置：规则抽取 + 宿主 LLM 结构化 + 模型校验，未配置 LLM 时退回规则结果并标注 needsReview；默认只预览不落盘，确认后传 save=true 写入，已有文件需 replace=true 覆盖。无本地财报时自动下载 |
| invest_filing_qa | 基于本地财报文件检索问答，带 [Cn] 引用 |
| invest_key_metrics | 关键业务指标提取：从财报文本抽取三大表之外的指标（默认资本开支、股票回购、股息），默认先构建，无财报文件时自动下载 |
| invest_download | 官方渠道下载财报（SEC/披露易/巨潮） |
| invest_earnings_call | 财报电话会纪要（逐字稿）：默认先查本地 `{workspace}/earnings-call/{ticker}/YYYY-QN.md`，只构建缺失季度；force=true 须用 startPeriod/endPeriod 指定窗口强制重建。默认只取英文原文；传 translate=true 才产出中文对照版 `YYYY-QN.zh.md`（已存在则直接复用） |
| invest_metrics | 指标目录 |
| invest_sql | 只读 SQL 验收 |
| invest_fx_rate | 实时汇率（1 交易币种 = X 报表币种） |
| invest_env_check | 检查/修复 Python 环境：财报 PDF 解析（.filing-venv + pdfplumber/pypdf/beautifulsoup4/lxml）默认必查；futu OpenD（.futu-venv + futu-api）在 sources.statements 或 sources.shareholderReturns 的 provider 设为 futu 时才检查（两者默认 eastmoney，默认不探测 futu）。install: true 自动安装 |
| invest_config_get / invest_config_set | 读写工作区用户配置（一期：segment-extraction 分部提取） |
| invest_strategy_list / invest_strategy_detail | 列出可回测策略与可调参数（已注册 turtle 海龟、vsa VSA 量价、trend 趋势跟踪/TSMOM、meanrev 布林带/RSI-2、livermore 利弗莫尔关键点、high52 52 周新高动量、vcp VCP 波动收缩） |
| invest_strategy_run | 回测交易策略：ticker + start/end + capital + params；输出收益、回撤、夏普、成交明细；同参数同数据自动复用已存结果，force=true 重算 |
| invest_strategy_query | 查询已保存回测：runId 取单次明细，或 ticker 取最近若干次摘要 |
| invest_strategy_explain | 策略诊断：给定 ticker + 单个观察日 date + 期望动作（buy/add/exit/hold），输出各策略横向对照 + 每个策略在观察日的关键指标 vs 阈值 + 未执行的原因 + 需要改的配置项（含建议值）。窗口由 lookbackYears 反推（默认 2 年）。CLI 同命令 `strategy-explain`，Web 同路由 `GET /invest/api/strategy/explain`，页面入口是交易策略 tab 的「动作偏差分析」切换 |
| invest_option_strategies | 列出期权推荐策略族：input（用户观点）、vertical（垂直价差）、straddle/strangle（跨式/宽跨式）、iron_condor（铁鹰式）、butterfly（蝶式）、classic（按 IV/HV 自动挑）、all（全族并行），含默认参数与是否需要用户输入 |
| invest_option_chain | 期权链查询/采集（futu OpenD）：默认只查本地，build=true 缺失时采集、force=true 强制刷新；返回到期日列表、选定到期日、合约数与快照日期 |
| invest_option_recommend | 期权组合推荐（凯利公式定仓）：ticker + date + price + confidence（0–100，90 非常有信心 / 80 相当 / 70 比较 / 60 较低）+ capital，结合当前与近几日期权量价，输出按凯利分数排序的组合建议（腿、最大盈亏、盈亏平衡、胜率、赔率、f*、建议张数、期望收益、净 delta）。strategy=input 必须给齐 date/price/confidence；其余族可只给 ticker。CLI `option-recommend`，Web `GET /invest/api/option/recommend` |
| invest_option_runs | 已保存的期权推荐：runId 取单次明细，或 ticker 取最近若干次摘要 |
| invest_diagnose | 个股诊断（多 agent 投资委员会）：协调者装配证据包（财务/分部/关键指标/技术面/估值/会计质量/格雷厄姆标尺/基础数据五年表）后，让基本面分析师、技术分析师、行业专家、公司评估专家（生意模式/管理层/价格三维打分）与六位投资大师（巴菲特、马克斯、西蒙斯、林奇、芒格、冯柳），共 10 名成员，实际清单以 `invest_diagnose_roles` 为准各自给交易建议；方向或置信度冲突时开多轮讨论，讨论结束后每位成员再提出一个「最希望投资者想清楚的问题」（独立一轮，不参与共识加权）；默认 50 步预算，到顶暂停并返回进展报告，用同一 sessionId + continue=true 续跑。roles/exclude 可按 id 裁剪成员，maxRounds=0 表示不再讨论直接收敛，某一轮讨论无人改变立场时也会自动提前收敛（报告标注「无人改变立场」并保留未解分歧）；基本面分析师（`dataReport: true` 的角色）首轮额外返回过去 5 年基础数据报告（`dataReport`：利润表/现金流/运营效率/股东回报，含同比、不满一年标注），报告中渲染为「基础数据报告」表；输出首行给「完整报告」链接与绝对路径，完整报告（含逐轮发言原文与证据包明细）落盘 `<workspace>/diagnosis/reports/<TICKER>-diagnosis-<时间戳>.md` |
| invest_diagnose_session | 只读查看已保存的诊断会话（进度、各成员观点、未收敛分歧），不消耗步数 |
| invest_diagnose_roles | 列出诊断委员会的角色清单（id、名称、类型、关注点、persona 来源）与当前步数/轮次/执行器设置 |
| invest_industry | 行业分析（多 agent 研究委员会）：industry 必填（随包 `coal` 煤炭开采 / `liner` 集装箱班轮运输 / `chipdesign` 芯片设计 / `hotel` 酒店住宿 / `oil` 石油天然气 / `payment` 支付与清算，见 `invest_industry_roles` / 配置目录），tickers 可覆盖成员公司；协调者按 `config/industry/sectors/<id>.json` 冻结行业口径与各成员公司证据包，四位分析师（market 市场体量 / moat 竞争优势 / profit 利润 / company 个股）先各自独立写模块并按分工产出报告字段（positioning/thesis/answer/matrix），审计师（auditor）核验、给出 `verified`/`conflict`/`missing` 并列出「本稿不能回答什么」；存在质询或审计矛盾时进入有界讨论（默认最多 2 轮，无人修改模块则提前收敛）。roles/exclude 按 id 裁剪角色，maxRounds=0 不再讨论直接收敛，默认 50 步预算到顶暂停，用同一 sessionId + continue=true 续跑。报告结构：一、报告摘要（一句话定位 + 4 条带数字中心论点 + 结论矩阵 + 本稿不能回答什么）→ 二、四个必答问题 → 三、证据与底稿（财务对比表/五力/护城河五源/ROE杜邦/利润桥/缺口表/审计意见与方法口径声明/来源总表/讨论与证据覆盖）；完整报告落盘 `<workspace>/industry/reports/<industryId>-industry-<时间戳>.md` 并在正文给出打开链接与绝对路径 |
| invest_industry_session | 只读查看已保存的行业分析会话（进度、各成员模块、未收敛分歧、审计结果），不消耗步数 |
| invest_industry_roles | 列出行业分析委员会的角色清单（id、名称、类型、关注点、persona 来源）、可用行业与当前步数/轮次/执行器设置 |

## 标准工作流

1. 用户问"X 的股票代码/财报类型" → invest_get_stock_ticker。
2. 用户问财务数据 → invest_financial_query；本地无数据时会自动补采一次。
3. 用户问分部数据 → invest_download(types=ANNUAL,10-Q 等) → invest_build（best-effort 分部提取）→ invest_segment_query。若用户要为新公司生成分部提取配置 → invest_generate_segment_config(ticker)（先预览；用户确认后再 save=true 落盘，已存在配置要 replace=true 才覆盖）。
4. 用户问财报细节（回购/分红/口径） → invest_download → invest_filing_qa。
5. 用户问电话会/业绩会说了什么 → invest_earnings_call（默认 build：先查本地纪要、只补缺失季度，默认只取英文原文；用户明确要中译时传 translate=true）；要把已存季度重新抓一遍时才用 mode=force + startPeriod/endPeriod。
6. 用户要求导出或核对原始数值 → invest_sql。
7. 实时三大表取数失败、关键指标（资本开支/回购/股息）提示"未定位到数值"、或用户问"为什么取不到数据/装不上依赖" → 先跑 invest_env_check，把诊断结论反馈给用户；需要自动安装时再传 install: true（会创建 <workspace>/.futu-venv 与 <workspace>/.filing-venv）。默认数据源是东方财富，此时 futu 不是必需项，不要因为没装 OpenD 就判定环境异常。提示"PDF 解析依赖缺失"时，说明是缺 pdfplumber/pypdf 而不是财报里没这个词；业务分部构建报 `No module named 'bs4'` 或提示 `HTML_DEPS_MISSING` 同理，缺的是 beautifulsoup4 + lxml（分部引擎导入期就要加载 HTML 解析器），补装后重建即可。
8. 用户问"用海龟/VSA/趋势/均值回归/利弗莫尔/52 周新高/VCP/某策略回测某标的" → 先 invest_strategy_list 确认策略 id 与参数，再 invest_strategy_run（strategy 默认 turtle；vsa/trend/meanrev/livermore/high52/vcp 显式传 strategy=；默认参数与 config/strategy/strategy.json 一致）；用户关心已有结果时用 invest_strategy_query。K 线来自本地 futu OpenD 缓存，OpenD 不可用时明确说明并建议 invest_env_check，不要用编造的行情假装回测成功。VSA 是量价确认类策略，信号稀疏、仓位暴露常低于趋势策略，解读时同时给出笔数、暴露度与 alpha，不要把低暴露策略的收益与满仓趋势策略直接对比。海龟默认带量能确认（`volumeConfirm: true`、`volumeMultiple: 1`，量比基准不含当根），即要求突破不缩量；调高 `volumeMultiple`（1.5–2.0）会明显减少笔数与暴露，同时显著降低收益，两种口径的收益不可混谈。用户想要裸通道突破时传 `volumeConfirm: false`。trend 的 `mode` 可选 dual_ma/tsmom/both，meanrev 的 `mode` 可选 bollinger/rsi2/either；livermore 的 `entries` 可选 continuation（上升趋势中突破整固箱体）/reversal（下跌趋势中破最近反弹高点）/either，它是唯一"试探建仓 + 金字塔加码"的多单位策略，解读时须同时给出 `units`（成交单位数）与 `maxLossPct`（10% 规则会在波动过大时直接放弃交易，笔数偏低是设计意图而非缺陷）；turtle 与 vsa 还支持 `volTargetPct`（年化波动率目标，>0 时按目标波动缩放头寸，0 沿用原口径）；high52 的 `requireMomentum`（新高的同时要求 12 个月动量为正，双确认）与 `volumeConfirm`（突破须放量）是两个独立过滤，解读时说明它们各砍掉了多少笔。vcp 要求基底内回撤逐次收窄（`contractionRatio`）且突破放量，形态成立本身就很稀有，样本期短的标的可能零笔成交，这是设计意图；解读时给出收缩次数与各次深度，不要把"没信号"当成参数配错。同一标的同一窗口下各策略表现差异很大，不要把单一窗口的优劣当作普适结论。
9. 用户问"为什么策略没买入/没加仓/没卖出""某天为什么没触发""我把参数改成 X 会不会就成交了" → 用 invest_strategy_explain（ticker + date 单个观察日 + action=buy/add/exit/hold，lookbackYears 控制回看年限、params 覆盖参数）。它给出每个策略在观察日的"条件 vs 阈值"对照表与差距，回答时直接引用未满足的那几条和对应参数，不要自己重算门槛；"改配置能不能成交"看建议表里的建议值是否落在参数可调范围（价格类差距靠调周期/阈值未必够），纯行情型差距要说明放宽参数也没用，只能换观察日或换策略。
10. 用户要"某股票到某日会涨到 X，帮我选个期权组合/该买几张" → invest_option_recommend（ticker + date + price + confidence + capital，strategy 默认 input）。confidence 是**分位数**不是打分：80 表示你认为到期达到目标价的概率是 80%，低于 50 视为没有方向观点（input 族会报错）。用户只想看经典策略、没给观点时传 strategy=classic（按 IV/HV 自动挑族）或直接指定 vertical/straddle/strangle/iron_condor/butterfly；想看全族排名用 all。首次跑会先采期权链（OpenD，较慢），可先跑 invest_option_chain 确认本地有没有数据、缺失时 build=true 采一次。回答时给出：标的人口径（现价/IV/HV/到期日）、组合腿与最大盈亏/盈亏平衡、凯利分数与建议张数、以及被拒候选的原因（被拒不代表没有机会，可能只是筛得太紧）。裸卖空默认禁止，无界亏损的组合不要自己加回来。
11. 用户问"上次那个期权推荐/历史推荐记录" → invest_option_runs（ticker 列摘要，runId 取明细）。相同输入 + 相同期权快照会复用已存结果（cached=true），要重算传 force=true。
12. 用户要"诊断某只股票/给个综合判断/多角度看看这只票" → invest_diagnose（ticker 必填；想快就用 maxSteps 调小或 maxRounds=0；只想听某几位就用 roles）。它内部会自己补采财务数据、取分部与关键指标、拉技术面快照与估值快照，不需要先手动 invest_build，但**首次运行较慢**，可先告诉用户正在采集。报告结构固定：委员会结论 → 各成员观点（公司评估专家在场时，其后附「公司评估打分」表）→ 分歧与讨论 → 专家提问 → 证据包覆盖 → 未完成的分支 → 免责声明。回答时直接引用成员观点与委员会加权结论，不要自己另起一套判断；「专家提问」一节是每位成员留给用户的一个问题，转述时保持原问题，不要替用户作答。
13. invest_diagnose 返回「诊断已暂停」时，**必须把暂停报告转述给用户并让用户决定**：继续（同 sessionId + continue=true）、加预算（再传 maxSteps）、或直接收敛（maxRounds=0）。不要自动续跑，也不要替用户判断"再跑几轮就够"。用户要查某次会话进度用 invest_diagnose_session（不耗步数）。
14. 诊断结论的解读口径：结论是成员判断的汇总而非可复现信号，同一标的多次运行可能不同；「证据包覆盖」里标 ❌ 的板块说明该成员**没看到**那块数据，不能当成"这块没问题"；「未完成的分支」表示部分成员调用失败，属部分运行；技术面依赖本地 futu OpenD 日线，不可用时技术分析师只看到「技术面不可用」。任何情况下都不把诊断报告表述为投资建议。

15. 用户要"分析某个行业/整个行业怎么样/看看煤炭或集运行业" → invest_industry（industry 用配置 id，如 coal / liner / chipdesign / hotel / oil / payment；tickers 可只保留关心的公司；想快用 maxSteps 调小或 maxRounds=0）。它会自动采集成员公司的财务、分部与关键指标证据，首次运行可能较慢，可先告知正在采集。回答时直接引用各模块的完整分析、审计师的核验结果与数据缺口清单，不要把缺失数据说成没有风险。invest_industry 返回「已暂停」时，把暂停报告与未收敛分歧转述给用户，让用户决定继续（同 sessionId + continue=true）、加预算（maxSteps）或直接收敛（maxRounds=0），不要自动续跑；查进度用 invest_industry_session。行业报告是成员判断的汇总，不构成投资建议。

16. 联网补齐与来源白名单：`config/infra/network.json` 的 `webWhitelist` 按境内 / 境外两组列出可信域名（预置东方财富、同花顺、国家统计局、沪深交易所、巨潮、SEC、Alphaliner 等），两组都留空即关闭校验；报告对每个引用链接做事后核验，白名单外来源标注「白名单外 / 无链接」并列入校验表，不改变结论本身。用户要调整可信站点时改工作区 `config/infra/network.json`，不要改安装包。**invest_diagnose** 的 `webGapFill`（默认 true）允许成员用宿主 web_fetch / web_search 补证据缺口；**invest_industry** 则不同：`webGapFill`（默认 true）由协调者按行业配置 `webQueries` 用宿主 `web.search` 一次性并发检索、按白名单过滤去重，冻结成证据包里的 `【联网补齐证据】` 块供全体成员引用，成员（尤其 `executor: inline` 无工具）不再各自联网。检索条数/结果数/超时/来源上限见 `config/industry/industry.json → webEvidence`，按行业按天缓存；宿主无 web 服务或查询失败时降级为「证据不足」并记警告，不阻断分析。模型记忆与无来源数字仍禁止，境外站点不可达时写「数据不足」。

## 回答规范

- 每个数值带期间标签（2025Q1 / FY2025）和口径（单季/累计/年报）。
- 金额单位：百万原币种；比率：%；缺失用 —，不要推测。
- 财报问答要标注 [Cn] 引用（文件名 + 行号）。
- 三大表与股东回报（股息/回购）**默认来自东方财富 datacenter**（免费、免鉴权，覆盖港股/A股/美股），无任何依赖；把 `provider` 设为 `futu` 时才走富途 OpenD，需要本地 Python + futu-api SDK + 已登录的 OpenD 客户端（脚本随包发布在插件 scripts/ 目录，无需外部 skills 路径）。设为 futu 时美股回购仍按市场路由到东方财富（富途回购接口只覆盖港股/A股）。
- 数据源可用 `sources.statements.provider` / `sources.shareholderReturns.provider` 覆盖（默认 `eastmoney`；设为 `futu` 才需要 OpenD 与 futu-api），对应的 `fallback`（默认 `false`）控制主源失败时是否降级到另一个源。降级会在构建结果的 `warnings` 与 `message` 里标注（`message` 末尾有「数据源 ...」），回答时若本次是降级取数应说明数据源。
- 东财股东回报的口径：A 股按已实施分红方案（每 10 股派现 × 方案股本）折算；港股/美股取自现金流量表的已付股息与回购股份，是**报告期口径**（如港股中报只披露半年累计），A 股现金流无回购字段，因此 A 股回购需靠关键字提取。跨源比较时注意这一差别。
- 回购按市场路由：富途企业行动接口只覆盖港股/A股回购，不支持美股回购；`provider: futu` 时美股回购直接走东方财富补齐（source=EASTMONEY），港股/A股回购走富途企业行动（source=FUTU_API）；`provider: eastmoney` 时回购全部来自东方财富。只有对应市场的源都取不到才回落到财报正文关键字提取（source=KEYWORD）。回答回购问题时按这个优先级解释数据来源。
- 两个源的数值口径存在已知差异（例如现金流量表的净利润起点、资本开支符号），比较跨源数据时先说明用的是哪个源。
- 财报文件下载（东方财富/披露易/巨潮）不依赖 futu SDK；下载后可用 invest_filing_qa 检索、invest_build 采集三大表、invest_segment_query 提取分部。
- 电话会纪要来自 stockanalysis.com（免费、免鉴权）；覆盖美股与港股，A 股无英文电话会索引（会明确返回"无逐字稿索引"），不要臆造内容。
- 中文对照版默认不生成，需显式传 translate=true；它由 LLM 翻译（`config.llm` 的 OpenAI 兼容端点优先，未配置时用宿主模型兜底）；引用数字请以英文原文为准。
- 用户想改配置（关键字指标规则、分部提取规则）：用 invest_config_get 查看生效值，invest_config_set 写入工作区覆盖（不会改动安装包）。
- 回测结论必须带区间、初始资金与成本假设（佣金/滑点/印花税）；已注册策略都只做多、只有日线，不把回测收益表述为实盘收益或投资建议。
- Web 页面 `http://127.0.0.1:18888/invest/ui` 有四个 tab：「公司列表」是默认首页（只读 fin_company，批量补行情快照与 ROE，卡片可打开报告目录或最新一期电话纪要文件，也可跳到该公司财务数据），之后依次是「财务数据」公司档案、「条件选股」与「交易策略」回测工作台；策略面板右上角可切到「动作偏差分析」，与 invest_strategy_explain 工具、CLI `strategy-explain` 等价。回测 tab 走同一套 `/invest/api/strategy/*` 路由，与 invest_strategy_run 等价；用户要按季度/半年/年度看分周期表现时，网页可直接切换统计周期（不重跑模拟），对话里则用 invest_strategy_query 取 runId 后说明该结果可再切片。
