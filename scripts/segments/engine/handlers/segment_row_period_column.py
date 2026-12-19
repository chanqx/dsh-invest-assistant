# -*- coding: utf-8 -*-
"""SegmentRowPeriodColumnHandler：TCOM 行=segment × 列=period 布局。"""
from __future__ import annotations

import logging
import re
from typing import Dict, List, Optional, Set

from .. import period_sequence, period_type_util
from ..html_support import HtmlExtractionSupport
from ..model import CompanyConfig, FinancialTable, Segment, TableRow

logger = logging.getLogger(__name__)

LAYOUT_ID = "SEGMENT_ROWS_PERIOD_COLUMNS"

# 成本/费用类词干：子串兜底匹配时，含这些词的标签描述成本而非收入，一律拒绝。
COST_LIKE_STEMS = (
    "cost", "expense", "expenditure", "loss from", "losses",
    "成本", "费用", "支出", "亏损", "損失",
)


class SegmentRowPeriodColumnHandler:
    priority_value = 200

    def __init__(self, support: HtmlExtractionSupport):
        self.support = support

    def priority(self) -> int:
        return self.priority_value

    def supports(self, table: FinancialTable, cfg: Optional[CompanyConfig]) -> bool:
        if cfg is None:
            return False
        if cfg.htmlLayout is None or cfg.htmlLayout.upper() != LAYOUT_ID:
            return False
        if not self.support.hasAnyDataRow(table):
            return False
        if not self._has_metric_row(table, cfg):
            return False
        return self._find_first_segment_row(table, cfg) >= 0

    def apply(self, table: FinancialTable, cfg: Optional[CompanyConfig],
              sink: Dict[str, Segment]) -> int:
        fyem = int(getattr(cfg, "fiscalYearEndMonth", 12) or 12) if cfg else 12
        if not self._has_metric_row(table, cfg):
            return 0
        default_quarter = period_type_util.determinePeriodType(table, fyem)
        if not default_quarter:
            default_quarter = "Q3"
        seq = period_sequence.build(table, default_quarter, fyem)
        if not seq:
            return 0
        currency_by_period = period_sequence.buildCurrencies(table, default_quarter, fyem)
        report_type = (table.getReportType() or "").upper()
        default_currency = (
            getattr(cfg, "currencyByReportType", {}).get(report_type) or cfg.defaultCurrency
        )
        # 仅当配置显式声明该报告类型的币种时才覆盖落库币种，避免影响其他公司（如 TCOM）。
        currency_override = getattr(cfg, "currencyByReportType", {}).get(report_type)
        unit_override = (
            getattr(cfg, "unitByReportType", {}).get(report_type) or cfg.defaultUnit
        )

        fallback_metric = self._first_metric_code(cfg)
        if fallback_metric is None:
            return 0

        skip_columns = self._percent_columns(table)

        hits = 0
        for row in table.getRows():
            label = (row.getLabel() or "").strip()
            if not label:
                continue
            seg_code = self._match_l1(label, cfg)
            if seg_code is None:
                continue
            metric_code = self._match_metric(label, cfg) or fallback_metric
            current = self.support.getOrCreateSegment(sink, cfg, seg_code)
            nums = self._extract_numeric_in_order(row, skip_columns)
            match_count = min(len(nums), len(seq))
            for idx in range(match_count):
                period = seq[idx]
                v = nums[idx]
                if not period or v is None:
                    continue
                # 保留 YTD 列（QTD6/QTD9/H）：下游 derive_ytd_quarters() 用它派生
                # Q2=QTD6−Q1、Q3=QTD9−QTD6、Q4=FY−QTD9；includePeriodTypes 过滤会
                # 在派生完成后剔除未声明的 YTD 期间。
                if not self._currency_accepted(currency_by_period, idx, default_currency):
                    continue
                self.support.addMetric(
                    current, metric_code, period, v, table, unit_override, currency_override
                )
                hits += 1
        return hits

    def _has_metric_row(self, table: FinancialTable, cfg: CompanyConfig) -> bool:
        """True when the table carries an explicit revenue/metric header row.

        Two failure modes this guards against:
        - Hotel operating-statistics tables reuse the very same "Manachised
          hotels" label for room counts, so label matching alone reads them as
          revenue.
        - Footnote tables carry rows like "Deferred revenue" or "Others"; a
          substring metric match treats those as a revenue breakdown.

        Matching here is exact (case-insensitive, trailing colon ignored) so
        "Deferred revenue" does not satisfy the gate, while a real revenue table
        always opens with "Revenues:" / "Net revenues".
        """
        # 平台表（TSM 6-K）把指标名写在表头/单元格而非行标签，由配置显式放行；
        # 未声明的公司（如 TCOM）仍走原来的严格门槛，避免酒店运营统计表被误读。
        if cfg is not None and getattr(cfg, "skipMetricRowGate", False):
            return True
        wanted = set()
        for rule in cfg.metricMappingRules or []:
            for raw in rule.rawMetricNames or []:
                if raw and raw.strip():
                    wanted.add(raw.strip().lower().rstrip(":"))
        if not wanted:
            return True
        for row in table.getRows():
            label = (row.getLabel() or "").replace("\u200b", "").strip().lower().rstrip(":")
            if label and label in wanted:
                return True
        return False

    def _find_first_segment_row(self, table: FinancialTable,
                                cfg: CompanyConfig) -> int:
        for i, row in enumerate(table.getRows()):
            label = (row.getLabel() or "").strip()
            if not label:
                continue
            if self._match_l1(label, cfg) is not None:
                return i
        return -1

    def _match_l1(self, label: str, cfg: CompanyConfig) -> Optional[str]:
        if cfg is None or not cfg.segments or label is None:
            return None
        label = self._normalize_label(label)
        label_lower = label.lower()
        # 1) equal (segmentName or aliases)
        for sc in cfg.segments:
            if sc.level != 1:
                continue
            if self._eq_ic(sc.segmentName, label):
                return sc.segmentCode
            for alias in sc.aliases or []:
                if self._eq_ic(alias, label):
                    return sc.segmentCode
        # 2) contains, restricted to a whole-word hit on a name-like row.
        #    「Retail costs」「Hotel operating costs」都以分部名开头，却描述成本，
        #    子串命中会把成本行当收入（ATAT 曾读出 -513,326）。
        if self._is_cost_like(label_lower):
            return None
        for sc in cfg.segments:
            if sc.level != 1:
                continue
            if self._contains_ic(label_lower, sc.segmentName):
                return sc.segmentCode
            for alias in sc.aliases or []:
                if self._contains_ic(label_lower, alias):
                    return sc.segmentCode
        return None

    def _match_metric(self, label: str, cfg: CompanyConfig) -> Optional[str]:
        if cfg is None or not cfg.metricMappingRules or label is None:
            return None
        lower = label.lower()
        for rule in cfg.metricMappingRules:
            for raw in rule.rawMetricNames or []:
                if raw is None or not raw.strip():
                    continue
                if raw.lower() in lower:
                    return rule.standardMetricCode
        return None

    @staticmethod
    def _first_metric_code(cfg: CompanyConfig) -> Optional[str]:
        if cfg is None or not cfg.metricMappingRules:
            return None
        return cfg.metricMappingRules[0].standardMetricCode

    @staticmethod
    def _currency_accepted(currency_by_period: List[str], idx: int,
                           default_currency: Optional[str]) -> bool:
        if default_currency is None or not default_currency.strip():
            return True
        if idx < 0 or idx >= len(currency_by_period):
            return True
        cur = currency_by_period[idx]
        if not cur:
            return True
        return cur.lower() == default_currency.lower()

    @staticmethod
    def _extract_numeric_in_order(row: TableRow,
                                  skip_columns: Optional[set] = None) -> List[float]:
        """Collect numeric cell values left-to-right.

        ``skip_columns`` holds column indices declared as percentage columns by a
        header row (``RMB | % | RMB | %``). Those columns carry the same figures
        as percentages and must not be mistaken for values; the value column next
        to them is kept, so the remaining order still matches the period sequence.
        例：ATAT 20-F 的 business-line 表是「收入 / % / 收入 / %」交错布局，
        不跳过 % 列会把百分比当收入（FY2024 变成 20.8）。
        """
        out: List[float] = []
        cells = row.getCells()
        if not cells:
            return out
        skips = skip_columns or set()
        for idx, c in enumerate(cells):
            if idx in skips:
                continue
            if c is None or not c.isNumeric():
                continue
            txt = c.getText() or ""
            if "%" in txt:
                continue
            out.append(c.getNumericValue())
        return out

    @staticmethod
    def _percent_columns(table: FinancialTable) -> Set[int]:
        """Column indices declared as percentage columns by a header row.

        A header row such as ``RMB | % | RMB | %`` interleaves value and ratio
        columns; the ratio columns must be skipped when reading values by
        position. Only rows whose text is exactly ``%`` before any data row are
        considered, so a stray ratio cell inside the body never hides a value.
        """
        skips: Set[int] = set()
        for row in table.getRows():
            cells = row.getCells() or []
            marks = [i for i, c in enumerate(cells)
                     if c is not None and (c.getText() or "").replace("\u200b", "").strip() == "%"]
            if not marks:
                continue
            # A header row declares the layout; a data row carrying one stray
            # "%" cell must not redirect the column mapping.
            if len(marks) >= 1 and all(
                not (c is not None and c.isNumeric()
                     and "%" not in (c.getText() or ""))
                for c in cells
            ):
                skips.update(marks)
                break
        return skips

    @staticmethod
    def _is_cost_like(label_lower: str) -> bool:
        """True when a label denotes a cost/expense line rather than revenue.

        Modeled on the vocabulary filings actually use ("costs", "expenses",
        "expenditure", "loss", 成本/费用/支出/亏损). Only consulted on the
        substring fallback, so a segment whose declared name contains one of
        these words still matches by exact equality first.
        """
        return any(stem in label_lower for stem in COST_LIKE_STEMS)

    @staticmethod
    def _normalize_label(label: str) -> str:
        """Strip footnote references that decorate a segment label.

        ``Others (1)`` / ``Retail（1）`` come from filing footnotes; without this
        the label never equals the configured segment name in strict mode.
        """
        text = (label or "").replace("\u200b", "").strip()
        text = re.sub(r"\s*[(（]\s*\d+\s*[)）]\s*$", "", text)
        return text.strip()

    @staticmethod
    def _eq_ic(a: Optional[str], b: Optional[str]) -> bool:
        return a is not None and b is not None and a.strip().lower() == b.strip().lower()

    @staticmethod
    def _contains_ic(label_lower: str, needle: Optional[str]) -> bool:
        if needle is None or not needle.strip():
            return False
        return needle.lower() in label_lower
