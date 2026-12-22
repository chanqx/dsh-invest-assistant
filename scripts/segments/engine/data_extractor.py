# -*- coding: utf-8 -*-
"""表格数据提取器：从解析后的 FinancialTable 中提取数值、周期、segment 信息。

数值归一化（normalizeToMillion）约定：
- 通用路径使用 floor 法（千→百万，向下取整）
- BEKE handler 使用 trunc-toward-zero 法（向零截断），与 html_support 保持一致
"""
from __future__ import annotations

import logging
import math
import re
from typing import Dict, List, Optional

from . import period_sequence, period_type_util, section_title_detector
from .metric_mapper import MetricMapper
from .model import (
    CompanyConfig,
    FinancialTable,
    MetricDict,
    Segment,
    SegmentMetric,
    TableCell,
    TableRow,
)
from .segment_recognizer import SegmentRecognizer

logger = logging.getLogger(__name__)


YEAR_RE = re.compile(r"\b(20\d{2})\b")
PERIOD_TYPE_RE = re.compile(r"(FY|Q[1-4]|H[12])$", re.IGNORECASE)

# 年报财报类型：这类报告中的分部表只披露全年数，无任何季度信号的裸年份表应按 FY 处理
_ANNUAL_REPORT_TYPES = ("10-K", "ANNUAL", "20-F")


class DataExtractor:
    def __init__(self, segmentRecognizer: SegmentRecognizer, metricMapper: MetricMapper):
        self.segmentRecognizer = segmentRecognizer
        self.metricMapper = metricMapper

    def _fyem(self) -> int:
        cfg = self.segmentRecognizer.getCompanyConfig() if self.segmentRecognizer else None
        return int(getattr(cfg, "fiscalYearEndMonth", 12) or 12) if cfg else 12

    def extractSegmentData(self, table: FinancialTable) -> List[Segment]:
        """从表格中提取 segment 数据。

        NOTE: We do NOT filter by includePeriodTypes here; YTD values (QTD6/QTD9)
        are retained so that downstream ytd_derivation can compute missing single
        quarters (Q4 = FY - QTD9, Q2 = QTD6 - Q1). The final filter is applied by
        the caller (FinancialExtractionService) after merge + derivation.
        """
        logger.info("Extracting segment data from table: %s", table.getTitle())
        segments = self.segmentRecognizer.recognizeSegments(table)
        for seg in segments:
            self._extract_metrics_for_segment(seg, table)
            self._extract_metrics_for_children(seg, table)
        self._aggregate_child_metrics(segments)
        return segments

    def filterSegmentsByPeriodType(self, segments: List[Segment]) -> List[Segment]:
        """Public: apply includePeriodTypes filter after derivation is complete."""
        self._filter_segments_by_period_type(segments)
        return [s for s in segments if s.segmentCode is not None or s.children is not None]

    def _extract_metrics_for_children(self, parent: Segment, table: FinancialTable) -> None:
        for child in parent.children:
            self._extract_metrics_for_segment(child, table)
            self._extract_metrics_for_children(child, table)

    def _extract_metrics_for_segment(self, segment: Segment, table: FinancialTable) -> None:
        possible = self._infer_possible_metrics(table)
        cfg = self.segmentRecognizer.getSegmentConfig(segment.segmentCode)
        allowed = cfg.metricCodes if cfg is not None else None
        if allowed is not None:
            possible = [m for m in possible if m in allowed]
        if not possible:
            return
        for metricCode in possible:
            row = self._find_segment_row_for_metric(segment, metricCode, table)
            if row is None:
                continue
            self._extract_metric_data_for_row(segment, metricCode, row, table)

    def _extract_metric_data_for_row(self, segment: Segment, metricCode: str,
                                     row: TableRow, table: FinancialTable) -> None:
        cells = row.getCells()
        title = table.getTitle() or ""
        title_year = self._extract_year(title)
        fyem = self._fyem()

        quarter = period_type_util.determinePeriodType(table, fyem)
        if not quarter:
            # 年报（10-K/ANNUAL/20-F）中无任何季度/月份信号的裸年份表（如 Apple 10-K 产品
            # 净销售表，表头仅 2024/2023/2022）披露的是全年数，按 FY 处理；
            # 其余报告（10-Q/8-K 等）缺信号时维持原兜底 Q3。
            rtype = (table.getReportType() or "").upper()
            quarter = "FY" if rtype in _ANNUAL_REPORT_TYPES else "Q3"

        seq = period_sequence.build(table, quarter, fyem)
        if not seq:
            if title_year > 0:
                seq = [f"{title_year - 1}{quarter}", f"{title_year}{quarter}"]
            else:
                return

        valid_cells: List[TableCell] = []
        for i in range(len(cells)):
            c = cells[i]
            if not c.isNumeric():
                continue
            is_pct = False
            if c.getText() is not None and "%" in c.getText():
                is_pct = True
            if i + 1 < len(cells):
                nxt = cells[i + 1].getText()
                if nxt == "%":
                    is_pct = True
            if is_pct:
                continue
            valid_cells.append(c)

        match_count = min(len(valid_cells), len(seq))
        for idx in range(match_count):
            period = seq[idx]
            cell = valid_cells[idx]
            # Retain YTD values (QTD6/QTD9/H) as well; downstream derive_ytd_quarters()
            # uses them to compute missing quarters (Q4=FY-QTD9, Q2=QTD6-Q1). The
            # period-type filter removes them if not in includePeriodTypes.
            if segment.getMetric(metricCode, period) is not None:
                continue
            metric = self._create_metric(metricCode, cell, table, period)
            segment.addMetric(metric)

    def _find_segment_row_for_metric(self, segment: Segment, metricCode: Optional[str],
                                     table: FinancialTable) -> Optional[TableRow]:
        section_header = self._find_metric_section_header_row(metricCode, table)
        start = section_header + 1 if section_header >= 0 else 0
        end = len(table.getRows())
        if section_header >= 0:
            nxt = self._find_next_section_header_row(table, section_header + 1)
            if nxt >= 0:
                end = nxt

        segmentName = segment.segmentName
        segmentCode = segment.segmentCode
        for i in range(start, min(end, len(table.getRows()))):
            row = table.getRows()[i]
            if row.getLabel() is None:
                continue
            lower_label = row.getLabel().lower().strip()
            if not self._matches_segment(lower_label, segmentCode, segmentName):
                continue
            # A segment heading row (e.g. "Automotive" above its product lines) has
            # no numbers; keep scanning for the row that actually carries the data
            # (e.g. "Total automotive").
            if any(c is not None and c.isNumeric() for c in (row.getCells() or [])):
                return row

        if section_header >= 0:
            # fallback: search the whole table without section (recursive with metric=None)
            return self._find_segment_row_for_metric(segment, None, table)
        return None

    def _matches_segment(self, lower_label: str, segmentCode: Optional[str],
                         segmentName: Optional[str]) -> bool:
        if self.segmentRecognizer.isExactMatch(segmentCode):
            return self.segmentRecognizer.match(lower_label, segmentCode)
        if self.segmentRecognizer.match(lower_label, segmentCode):
            return True
        candidates: List[str] = []
        if segmentCode is not None:
            candidates.append(segmentCode.lower())
            candidates.append(segmentCode.replace("_", " ").lower())
        if segmentName is not None:
            candidates.append(segmentName.lower().strip())

        trimmed = lower_label.strip()
        for cand in candidates:
            if trimmed == cand:
                return True
            if trimmed.endswith(" - " + cand):
                return True
            if trimmed.endswith("- " + cand):
                return True
            if trimmed.startswith("- " + cand):
                return True
            if (trimmed.startswith(cand + " ") or trimmed.startswith(cand + "(")
                    or trimmed.startswith(cand + "-")):
                return True
            if (" " + cand + " " in lower_label
                    or lower_label.startswith(cand + " ")
                    or lower_label.endswith(" " + cand)):
                return True

        if segmentName is not None:
            parts = segmentName.lower().split()
            if len(parts) >= 2:
                match_count = sum(1 for p in parts if p in lower_label)
                if match_count == len(parts):
                    if "international" in lower_label and "international" not in segmentName.lower():
                        return False
                    if "china" in lower_label and "china" not in segmentName.lower():
                        return False
                    return True
        return False

    def _find_metric_section_header_row(self, metricCode: Optional[str],
                                        table: FinancialTable) -> int:
        if metricCode is None:
            return -1
        keywords = self._get_metric_keywords(metricCode)
        if not keywords:
            return -1
        for i, row in enumerate(table.getRows()):
            if row.getLabel() is None:
                continue
            lower_label = row.getLabel().lower().strip()
            if not any(k in lower_label for k in keywords):
                continue
            # OPERATING_INCOME 的关键词只有 "operating"/"income"/"profit" 这类宽泛词，
            # 「Cost of sales and operating expenses:」也会命中；它不是经营利润段，
            # 必须跳过，否则会把这组成本行误标成 OPERATING_INCOME（AMD 2025Q2 即如此）。
            if metricCode == "OPERATING_INCOME" and self._is_cost_or_expense_header(lower_label):
                continue
            if section_title_detector.isSectionTitleRow(row, lower_label):
                return i
        # shortcut fallback via title
        if table.getTitle() is not None:
            lower_title = table.getTitle().lower()
            for kw in keywords:
                if kw in lower_title and not self._title_mentions_other_metrics(lower_title, metricCode):
                    return -1
        return -1

    # 这些短语说明标题行是成本/费用段，不是经营利润段（用于排除 OPERATING_INCOME 误命中）
    _COST_OR_EXPENSE_HEADER_PHRASES = (
        "cost of sales", "cost of revenue", "cost of goods", "costs and expenses",
        "cost and expense", "costs and operating expenses",
        "operating expense", "营业成本", "营业费用", "销售成本",
    )

    def _is_cost_or_expense_header(self, lower_label: str) -> bool:
        return any(p in lower_label for p in self._COST_OR_EXPENSE_HEADER_PHRASES)

    def _title_mentions_other_metrics(self, lower_title: str, current: str) -> bool:
        has_revenue = self._matches_revenue_title(lower_title)
        has_operating = ("operating income" in lower_title or "operating profit" in lower_title
                        or "income from operations" in lower_title
                        or "经营利润" in lower_title or "营业利润" in lower_title)
        has_gross = "gross profit" in lower_title or "毛利" in lower_title
        has_ebit = "ebit" in lower_title
        other = 0
        if has_revenue and current != "REVENUE": other += 1
        if has_operating and current != "OPERATING_INCOME": other += 1
        if has_gross and current != "GROSS_PROFIT": other += 1
        if has_ebit and current not in ("ADJUSTED_EBITA", "EBIT", "EBITDA"): other += 1
        return other >= 1

    def _find_next_section_header_row(self, table: FinancialTable, start: int) -> int:
        for i in range(start, len(table.getRows())):
            row = table.getRows()[i]
            if row.getLabel() is None:
                continue
            lower_label = row.getLabel().lower().strip()
            contains_kw = any(x in lower_label for x in (
                "revenue", "sales", "income", "profit", "expense", "cost", "loss", "supplemental"))
            if contains_kw and section_title_detector.isSectionTitleRow(row, lower_label):
                return i
        return -1

    # 非收入类的 "sales" 短语，避免 "Net Sales Mix"（占比表）/ "sales growth" 等误判为收入段标题
    _NON_REVENUE_SALES_PHRASES = ("mix", "growth", "per store", "price", "volume",
                                  "marketing", "tax", "return", "allowance")
    # 非经营性收入类的 "revenue" 短语：递延收入/未实现收入 等属于资产负债表项目，不是分部营业收入
    _NON_OPERATING_REVENUE_PHRASES = ("unearned revenue", "deferred revenue",
                                      "unearned income", "deferred income",
                                      "contract liabilities", "contracted revenue",
                                      "future recognition")

    def _matches_revenue_title(self, lower_text: str) -> bool:
        """判断文本是否指向收入（Revenue / Net Sales）段标题。

        Amazon/Apple 等美股公司在财报里使用 "Net sales" 表示营业收入，而不是 "revenue"。
        这里额外识别 "net sales" / 独立出现的 "sales"，并排除 "sales mix" / "sales growth" 等非收入用法。
        同时排除 "unearned revenue"/"deferred revenue"（递延收入，属于负债，不是分部收入）。
        """
        if not lower_text:
            return False
        # Exclude balance-sheet "revenue" terms (unearned/deferred) that match on "revenue" but
        # are NOT operating segment revenue
        for exc in self._NON_OPERATING_REVENUE_PHRASES:
            if exc in lower_text:
                return False
        if "revenue" in lower_text or "revenues" in lower_text:
            return True
        if "收入" in lower_text or "营收" in lower_text:
            return True
        if "net sales" in lower_text:
            # 排除 "net sales mix"（占比表）等 —— 含 "mix" 直接视为非收入段
            for exclude in self._NON_REVENUE_SALES_PHRASES:
                if exclude in lower_text:
                    return False
            return True
        # 单独 "sales" 且在段标题位置（不是 "sales growth" 之类短语）时才认为是收入
        if "sales" in lower_text:
            for exclude in self._NON_REVENUE_SALES_PHRASES:
                if exclude in lower_text:
                    return False
            return True
        return False

    def _get_metric_keywords(self, metricCode: str) -> List[str]:
        if metricCode == "REVENUE":
            return ["revenue", "revenues", "net sales", "sales", "收入", "营收"]
        if metricCode == "OPERATING_INCOME":
            return ["operating", "income", "profit", "利润", "收益"]
        if metricCode == "ADJUSTED_EBITA":
            return ["ebita", "ebit", "调整后"]
        return []

    # Titles that mention "segment" but are NOT segment results (balance-sheet items,
    # deferred revenue, other segment-related disclosures).
    _NON_SEGMENT_RESULTS_KEYWORDS = ("unearned revenue", "deferred revenue",
                                     "unearned income", "contract liabilities",
                                     "expected future recognition", "reconciliation")

    def _is_segment_results_title(self, lower_title: str) -> bool:
        """Title refers to a segment results / segment financials table (not a disclosure)."""
        if not lower_title:
            return False
        for kw in self._NON_SEGMENT_RESULTS_KEYWORDS:
            if kw in lower_title:
                return False
        return "segment" in lower_title

    def _infer_possible_metrics(self, table: FinancialTable) -> List[str]:
        title = table.getTitle()
        lower_title = title.lower() if title else ""

        has_rev_section = False
        has_oi_section = False
        has_ebita_section = False
        for r in table.getRows():
            label = r.getLabel()
            if label is None:
                continue
            ll = label.lower().strip()
            if section_title_detector.isSectionTitleRow(r, ll):
                if self._matches_revenue_title(ll):
                    has_rev_section = True
                if ("operating income" in ll or "operating profit" in ll
                        or "income from operations" in ll):
                    has_oi_section = True
                if "ebita" in ll:
                    has_ebita_section = True

        metrics: List[str] = []
        is_segment_table = self._is_segment_results_title(lower_title)
        has_revenue = (self._matches_revenue_title(lower_title) or has_rev_section)
        has_prof = ("profitability" in lower_title or "profit" in lower_title
                    or "operating income" in lower_title or "经营利润" in lower_title
                    or has_oi_section)
        has_adjusted_ebita = ("adjusted ebita" in lower_title or "调整后ebita" in lower_title
                              or "经调整ebita" in lower_title or "ebita by segment" in lower_title
                              or has_ebita_section)
        has_ebita = ("ebita" in lower_title and not has_adjusted_ebita)
        has_ebitda = "ebitda" in lower_title
        has_ebit = ("ebit" in lower_title and not has_ebita and not has_ebitda)

        if is_segment_table or has_rev_section or has_oi_section or has_ebita_section:
            if has_revenue:
                metrics.append("REVENUE")
            if has_adjusted_ebita:
                metrics.append("ADJUSTED_EBITA")
            elif has_ebitda:
                metrics.append("EBITDA")
            elif has_ebita:
                metrics.append("ADJUSTED_EBITA")
            elif has_ebit:
                metrics.append("EBIT")
            elif has_prof:
                metrics.append("OPERATING_INCOME")
            if not metrics:
                metrics.extend(["REVENUE", "OPERATING_INCOME", "ADJUSTED_EBITA"])
            return metrics

        if ("adjusted ebita" in lower_title or "经调整ebita" in lower_title
                or "调整后ebita" in lower_title or "ebita by segment" in lower_title):
            metrics.append("ADJUSTED_EBITA")
        if "ebit" in lower_title and "EBIT" not in metrics:
            metrics.append("EBIT")
        if ("operating income" in lower_title or "经营利润" in lower_title
                or "营业利润" in lower_title):
            metrics.append("OPERATING_INCOME")
        if self._matches_revenue_title(lower_title):
            metrics.append("REVENUE")

        if not metrics:
            single = self._infer_metric_from_table(table)
            if single is not None:
                metrics.append(single)
        return metrics

    def _infer_metric_from_table(self, table: FinancialTable) -> Optional[str]:
        title = table.getTitle()
        if title is None:
            return None
        lt = title.lower()
        if ("adjusted ebita" in lt or "经调整ebita" in lt
                or "调整后ebita" in lt or "ebita by segment" in lt):
            return "ADJUSTED_EBITA"
        if self._matches_revenue_title(lt):
            return "REVENUE"
        if "ebitda" in lt:
            return "EBITDA"
        if "ebit" in lt:
            return "EBIT"
        if "operating income" in lt or "经营利润" in lt or "营业利润" in lt:
            return "OPERATING_INCOME"
        if "net income" in lt or "净利润" in lt:
            return "NET_INCOME"
        if "cost" in lt or "成本" in lt:
            return "COST_OF_REVENUE"
        if "expense" in lt or "费用" in lt:
            return "OPERATING_EXPENSES"
        return None

    def _extract_year(self, text: str) -> int:
        if not text:
            return 0
        m = YEAR_RE.search(text)
        return int(m.group(1)) if m else 0

    def _create_metric(self, metricCode: str, cell: TableCell, table: FinancialTable,
                       period: str) -> SegmentMetric:
        m = SegmentMetric()
        m.metricCode = metricCode
        m.period = period
        d = self.metricMapper.getMetricByCode(metricCode)
        if d is not None:
            m.metricName = d.metricName
        m.value = self._normalize_to_million(cell.getNumericValue(), table.getUnit())
        m.currency = table.getCurrency()
        m.unit = "million"
        m.sourceType = "TABLE_EXTRACT"
        m.sourceLocation = table.getTableId()
        m.confidenceScore = self._calculate_confidence(cell, table)
        return m

    def _normalize_to_million(self, value: float, unit: Optional[str]) -> float:
        """将数值归一化为百万单位，使用 floor 法（非 trunc-toward-zero）。"""
        if unit is None or not unit.strip():
            return value
        lower = unit.lower().strip()
        if "million" in lower or "百万" in lower:
            return value
        if "thousand" in lower or "千" in lower:
            return math.floor(value / 1000.0)
        if "billion" in lower or "十亿" in lower:
            return math.floor(value * 1000.0)
        return value

    def _calculate_confidence(self, cell: TableCell, table: FinancialTable) -> int:
        conf = 80
        if cell.isParentheses:
            conf -= 5
        if table.getUnit() is not None:
            conf += 5
        if table.getCurrency() is not None:
            conf += 5
        return max(0, conf)

    # ---- aggregation ----
    def _aggregate_child_metrics(self, segments: List[Segment]) -> None:
        for s in segments:
            self._aggregate_child_metrics(s.children)
            if not s.metrics and s.children:
                self._aggregate_from_children(s)

    def _aggregate_from_children(self, parent: Segment) -> None:
        # {(metricCode, period): totalValue}
        aggregated: Dict[str, Dict[str, float]] = {}
        currency_map: Dict[str, str] = {}
        for child in parent.children:
            for m in child.metrics:
                key = f"{m.metricCode}|{m.period}"
                bucket = aggregated.setdefault(key, {})
                bucket["value"] = bucket.get("value", 0.0) + (m.value or 0.0)
                if m.currency is not None:
                    currency_map[m.metricCode] = m.currency
        for key, bucket in aggregated.items():
            parts = key.split("|", 1)
            code = parts[0]
            period = parts[1] if len(parts) > 1 else ""
            total = bucket.get("value")
            if total is not None:
                agg = SegmentMetric()
                agg.metricCode = code
                agg.metricName = self._get_metric_name(code)
                agg.value = total
                agg.period = period
                agg.currency = currency_map.get(code)
                agg.unit = "million"
                agg.sourceType = "AGGREGATED"
                agg.sourceLocation = "aggregated from children"
                agg.confidenceScore = 70
                parent.addMetric(agg)

    def _get_metric_name(self, code: str) -> str:
        d = self.metricMapper.getMetricByCode(code)
        return d.metricName if d is not None else code

    # ---- period-type filter ----
    def _filter_segments_by_period_type(self, segments: List[Segment]) -> None:
        cfg = self.segmentRecognizer.getCompanyConfig()
        include = cfg.includePeriodTypes if cfg is not None else None
        if not include:
            return
        for s in segments:
            self._filter_one(s, include)
            if s.children:
                self._filter_segments_by_period_type(s.children)

    def _filter_one(self, segment: Segment, include: List[str]) -> None:
        if not segment.metrics:
            return
        filtered: List[SegmentMetric] = []
        for m in segment.metrics:
            p = m.period
            if not p:
                filtered.append(m)
                continue
            pt = self._extract_period_type(p)
            if pt in include:
                filtered.append(m)
        segment.setMetrics(filtered)

    def _extract_period_type(self, period: Optional[str]) -> str:
        if not period or not period.strip():
            return ""
        m = PERIOD_TYPE_RE.search(period.strip())
        if m:
            return m.group(1).upper()
        return ""

    # ---- Multi-table extraction (unused in HTML orchestrator path but keeps API parity) ----
    def extractFromMultipleTables(self, tables: List[FinancialTable]) -> List[Segment]:
        all_segments: List[Segment] = []
        for t in tables:
            self._merge_segments(all_segments, self.extractSegmentData(t))
        return [s for s in all_segments if s is not None and s.segmentCode]

    def _merge_segments(self, target: List[Segment], source: List[Segment]) -> None:
        for src in source:
            existing = self._find_by_name(target, src.segmentName)
            if existing is None:
                target.append(src)
            else:
                for m in src.metrics:
                    if existing.getMetric(m.metricCode, m.period) is None:
                        existing.addMetric(m)
                self._merge_segments(existing.children, src.children)

    def _find_by_name(self, segments: List[Segment], name: Optional[str]) -> Optional[Segment]:
        if not name:
            return None
        for s in segments:
            if s.segmentName and s.segmentName.lower() == name.lower():
                return s
            found = self._find_by_name(s.children, name)
            if found is not None:
                return found
        return None
