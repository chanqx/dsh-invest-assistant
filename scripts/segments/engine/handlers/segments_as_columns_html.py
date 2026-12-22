# -*- coding: utf-8 -*-
"""SegmentsAsColumnsHtmlHandler：分部作列、指标作行、一表一期间的 HTML 分部表。

美股公司（如 Micron/MU）在 10-Q/10-K 里用这种布局披露分部损益::

    Quarter Ended May 28, 2026 | CMBU | CDBU | MCBU | AEBU | All Other | Unallocated | Total
    Revenue                    | $13,769 | $11,524 | ...
    Operating income           | $10,793 | $9,519  | ...

表头行的 cells 是分部名、label 是期间短语；数据行的 label 是指标名、cells 是各分部
数值。数值 cell 之间常夹着 '$' 与空格，且每个分部占固定数量的物理列，因此按
``group = len(data_cells) // len(header_cells)`` 把数据行分组，再按表头分部列索引取
对应组的第一个数值，避免直接抽取所有数值导致分部错位。

期间从表头 label 解析（quarter/nine months/year ended + 年份 + 财年结束月），
得到 Qn / QTD9 / FY 标签；QTD6/QTD9 保留给下游 ytd_derivation 推导单季。
"""
from __future__ import annotations

import logging
import re
from typing import Dict, List, Optional, Tuple

from .. import period_sequence, period_type_util
from ..html_support import HtmlExtractionSupport
from ..model import CompanyConfig, FinancialTable, Segment, TableRow

logger = logging.getLogger(__name__)

# 表头 label 必须含期间短语，才认定是"一表一期间"分部表（而非普通分部列表）。
_PERIOD_PHRASE_RE = re.compile(
    r"quarter ended|three months ended|nine months ended|six months ended|"
    r"year ended|fiscal year ended|twelve months ended",
    re.IGNORECASE,
)
_YEAR_RE = re.compile(r"\b(20\d{2})\b")


def _clean(text: Optional[str]) -> str:
    return (text or "").replace("\u200b", "").replace("\xa0", " ").strip()


class SegmentsAsColumnsHtmlHandler:
    """自识别 handler：无需在配置里声明 htmlLayout，靠表头结构自动判定。"""

    priority_value = 250  # 早于 GenericHtmlLayoutHandler(999)，晚于专用 htmlLayout handlers

    def __init__(self, support: HtmlExtractionSupport):
        self.support = support

    def priority(self) -> int:
        return self.priority_value

    def supports(self, table: FinancialTable, cfg: Optional[CompanyConfig]) -> bool:
        if cfg is None or not cfg.segments:
            return False
        if (cfg.tableMode or "").upper() == "MULTI_METRIC":
            return False
        header_idx, _ = self._find_segment_header(table, cfg)
        if header_idx < 0:
            return False
        return self._has_metric_data_row(table, cfg, header_idx)

    def apply(self, table: FinancialTable, cfg: CompanyConfig,
              sink: Dict[str, Segment]) -> int:
        header_idx, col_segments = self._find_segment_header(table, cfg)
        if header_idx < 0 or not col_segments:
            return 0
        period = self._period_of(table, cfg, header_idx)
        if not period:
            return 0
        header_cells = table.getRows()[header_idx].getCells() or []
        header_count = len(header_cells)
        if header_count <= 0:
            return 0
        # Position of each header cell among the non-empty header labels. Some
        # filings (Toyota's 20-F) pad each segment column with spacer cells, so
        # the header and the data rows have different physical column counts;
        # the k-th non-empty header label then lines up with the k-th number.
        label_pos: Dict[int, int] = {}
        pos = 0
        for ci, cell in enumerate(header_cells):
            if _clean(cell.getText()):
                label_pos[ci] = pos
                pos += 1

        hits = 0
        for row in table.getRows()[header_idx + 1:]:
            metric_code = self._metric_of(row, cfg)
            if metric_code is None:
                continue
            cells = row.getCells() or []
            if not cells:
                continue
            if len(cells) % header_count == 0:
                # MU-style tables: a fixed number of physical columns per segment.
                group = len(cells) // header_count
                for cell_idx, seg_code in col_segments:
                    group_cells = cells[cell_idx * group:(cell_idx + 1) * group]
                    value = self._first_numeric(group_cells)
                    if value is None:
                        continue
                    segment = self.support.getOrCreateSegment(sink, cfg, seg_code)
                    self.support.addMetric(segment, metric_code, period, value, table, cfg.defaultUnit)
                    hits += 1
                continue
            # Padded-column layout: align the k-th non-empty header label with
            # the k-th numeric cell. Require numbers for at least two configured
            # segments: a row that only fills one segment's column is a sub-item
            # of that segment (e.g. Toyota's "Vehicles" line), not a segment metric.
            numbers = self._numbers(cells)
            found: List[Tuple[str, float]] = []
            for cell_idx, seg_code in col_segments:
                at = label_pos.get(cell_idx, cell_idx)
                if at >= len(numbers):
                    continue
                found.append((seg_code, numbers[at]))
            if len(found) < 2:
                continue
            for seg_code, value in found:
                segment = self.support.getOrCreateSegment(sink, cfg, seg_code)
                self.support.addMetric(segment, metric_code, period, value, table, cfg.defaultUnit)
                hits += 1
        return hits

    # --- helpers ---------------------------------------------------------------

    def _segment_names(self, cfg: CompanyConfig) -> Dict[str, str]:
        """Build normalized segment-label -> segmentCode lookup (exact match)."""
        out: Dict[str, str] = {}
        for sc in cfg.segments or []:
            if not sc.segmentCode:
                continue
            for name in [sc.segmentCode, sc.segmentName] + list(sc.aliases or []):
                if name:
                    out[_clean(name).lower()] = sc.segmentCode
        return out

    def _find_segment_header(self, table: FinancialTable,
                             cfg: CompanyConfig) -> Tuple[int, List[Tuple[int, str]]]:
        """Return (row_index, [(cell_index, segmentCode), ...]) of the segment header row.

        The period phrase may sit on the header row itself (MU style) or in the
        text around the table (`table.period`, Toyota style); the header only has
        to be the row that names the segment columns.
        """
        names = self._segment_names(cfg)
        for idx, row in enumerate(table.getRows()[:6]):
            found: List[Tuple[int, str]] = []
            seen: set = set()
            for ci, cell in enumerate(row.getCells() or []):
                code = names.get(_clean(cell.getText()).lower())
                if code and code not in seen:
                    found.append((ci, code))
                    seen.add(code)
            if len(found) >= 2 and self._period_of(table, cfg, idx):
                return idx, found
        return -1, []

    @staticmethod
    def _period_text(table: FinancialTable, row: TableRow) -> Optional[str]:
        """The period wording: the header label when it carries one, else the table hint."""
        label = _clean(row.getLabel()).lower()
        if _PERIOD_PHRASE_RE.search(label) or _YEAR_RE.search(label):
            return label
        hint = _clean(getattr(table, "period", None)).lower()
        return hint or None

    def _period_of(self, table: FinancialTable, cfg: CompanyConfig, header_idx: int) -> Optional[str]:
        text = self._period_text(table, table.getRows()[header_idx])
        if not text:
            return None
        m = _YEAR_RE.search(text)
        if not m:
            return None
        year = int(m.group(1))
        fyem = int(getattr(cfg, "fiscalYearEndMonth", 12) or 12)
        m2q = period_type_util._build_month_to_quarter_map(fyem)
        suffix = period_type_util._from_period_phrase(text, m2q)
        if not suffix:
            return None
        mon = period_sequence._find_month(text)
        if suffix in ("Q1", "Q2", "Q3", "Q4"):
            if not mon:
                return None
            eff_mon = period_type_util.effective_period_month(text, mon)
            fy = period_sequence._fiscal_year(year, period_sequence.MONTH_NUM[eff_mon], fyem)
            return f"{fy}{m2q[eff_mon]}"
        # FY / QTD6 / QTD9: normalise to the fiscal year the period ends in.
        if mon:
            eff_mon = period_type_util.effective_period_month(text, mon)
            year = period_sequence._fiscal_year(year, period_sequence.MONTH_NUM[eff_mon], fyem)
        # A "first half ended ..." table reports a half-year, not a YTD column
        # waiting to be differenced: emit the H1 label used by the PDF path.
        if suffix == "QTD6" and "first half" in text:
            return f"{year}H1"
        return f"{year}{suffix}"

    def _metric_of(self, row: TableRow, cfg: CompanyConfig) -> Optional[str]:
        label = _clean(row.getLabel()).lower()
        if not label:
            return None
        for rule in cfg.metricMappingRules or []:
            if not rule.standardMetricCode:
                continue
            for raw in rule.rawMetricNames or []:
                if raw and raw.strip() and raw.strip().lower() in label:
                    return rule.standardMetricCode
        return None

    def _has_metric_data_row(self, table: FinancialTable, cfg: CompanyConfig,
                             header_idx: int) -> bool:
        for row in table.getRows()[header_idx + 1:]:
            if self._metric_of(row, cfg) is None:
                continue
            if any(c is not None and c.isNumeric() for c in (row.getCells() or [])):
                return True
        return False

    @staticmethod
    def _first_numeric(cells: List) -> Optional[float]:
        for c in cells:
            if c is not None and c.isNumeric():
                return c.getNumericValue()
        return None

    @staticmethod
    def _numbers(cells: List) -> List[float]:
        """Numeric cell values in order, skipping percentage columns."""
        out: List[float] = []
        for idx, c in enumerate(cells):
            if c is None or not c.isNumeric():
                continue
            if "%" in (c.getText() or ""):
                continue
            if idx + 1 < len(cells) and _clean(cells[idx + 1].getText()) == "%":
                continue
            out.append(c.getNumericValue())
        return out
