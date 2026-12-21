# scripts/segments/engine

纯 Python 分部报告提取引擎，支持 HTML（美股 SEC filings）和 PDF（港股/A 股）两类文件，
通过 `FileSegmentParser` 接口统一抽象。

本引擎由 `scripts/segments/extract_segments.py` 调用；本插件（dsh-invest-assistant）总是显式传入
`--files`，因此 `file_filter.py` 的 `workspace/portfolio/<TICKER>/filings/` 目录约定只在脱离插件
单独使用该引擎时才会生效——插件的财报目录是 `<workspace>/financial_reports/<TICKER>/`。

## Modules（top-down）

- `model.py` — Segment / SegmentMetric / FinancialTable / TableRow / TableCell /
  CompanyConfig / SegmentConfig / MetricDict / PdfColumnMapping / Layout / RowDescriptor
- `config_loader.py` — 从 `../../config/segment/extraction/` 加载 `<TICKER>.json` 公司配置
- `metric_mapper.py` — 加载 `config/segment/extraction_metric_dict.json`（指标名映射表）
- `file_filter.py` — 遍历 `workspace/portfolio/<TICKER>/filings/`；US → 主 HTML 文档，HK/CN → PDF
  （仅在调用方未显式传 `--files` 时使用，见上）
- `filing_context.py` — 从父目录名解析报告期（FY/H1/H2/Q1..Q4）；
  解析 `CURRENT_Q/PRIOR_Q/CURRENT_P/PRIOR_P` 周期占位符
- `html_parser.py` — BeautifulSoup 实现的 HTML 表格解析器，保留 `mergeSplitParentheses` 处理
- `period_type_util.py` — 表格级周期分类器（FY/H1/Q1..Q4）
- `period_sequence.py` — 列维度（period, currency）序列构建
- `section_title_detector.py` — 冒号/加粗/空行等 section 标题启发式检测
- `segment_recognizer.py` — 配置优先的 segment 匹配，配置未命中时走结构回退
- `html_support.py` — `normalizeToMillion`（截尾法 unit 换算）以及 Segment/Metric 写入工具
- `data_extractor.py` — 行/列数据提取器
- `handlers/` — HTML layout handlers：
  - `SegmentContributionHandler`（BEKE press-release 块）
  - `SegmentRowPeriodColumnHandler`（TCOM 行为 segment、列为多周期）
  - `GenericHtmlLayoutHandler`（BABA/PDD/MSFT/GOOG 兜底）
- `html_orchestrator.py` — HTML handler 按优先级排序分派
- `html_segment_parser.py` — HTML 的 `FileSegmentParser` 实现（组合 `html_parser` + `html_orchestrator`）
- `pdf_parser.py` — PDF 的 `FileSegmentParser` 实现；进程内调用 `extract_pdf_tables.extract_tables()`，
  通过 consumed-table 算法分派给 PdfLayoutHandler 策略
- `pdf_layout_handler.py` — PDF layout handler 的 ABC 及 `as_rows()` 辅助方法
- `pdf_support.py` — PDF 侧数值解析、TOTAL 一致性校验、Segment/Metric 写入工具；
  unit 归一化复用 `html_support.normalizeToMillion`
- `pdf_handlers/` — PDF layout handlers：
  - `SegmentsAsColumnsHandler` — 列为 segments、行为指标、单周期（腾讯收入/毛利块）
  - `SegmentsAsRowsHandler` — 行为 segments、列为周期、单指标（腾讯多周期块）
  - `SubsegmentMatrixHandler` — 列为 L1 segments、行为 L2 收入行 + L1 成本/经营利润行（美团）
- `extraction_service.py` — 入口 `FinancialExtractionService`；装配各 parser，暴露
  `extractFromFile(Path)`、`extractSegments(ticker, fyStart, fyEnd)`、`extractFromHtmlContent(str)`

## 手动运行

本引擎没有自动化测试；改动后请用真实财报文件回归（插件侧的调用方式）：

```
pip install -q -r scripts/segments/requirements.txt
python scripts/segments/extract_segments.py --ticker 00700 \
  --workspace <workspace> --output out.json --flat \
  --config-dir config/segment/extraction \
  --files <workspace>/financial_reports/00700/<file1>.pdf <file2>.pdf ...
```
