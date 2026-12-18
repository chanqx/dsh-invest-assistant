# -*- coding: utf-8 -*-
"""分部作行 + 表内多期间分组的 HTML 分部表 handler（OXY 式）。

这类表把分部放在行 label，列是别的维度（地理/产品），数值取 "Total" 列，
同一张表里用独立的期间分组行分隔多个期间::

    millions              | United States | International | Eliminations | Total  <- 表头列
    Three months ended September 30, 2026                                        <- 期间分组行
    Oil and gas                                                                   <- 分部标题行(cells空)
    Oil                   | $4,697 | $814 | $— | $5,511
    NGL                   | 618    | 95   | —  | 713
    Segment total         | $5,617 | $1,008 | $— | $6,625                       <- Oil and gas 汇总
    Midstream and marketing | $112 | $475 | $— | $587                            <- 另一分部(直接带数值)

取每个分部对应行的 "Total" 列数值。Oil and gas 用其 "Segment total" 子行，
Midstream and marketing 直接用其自身行。期间从分组行 label 解析。
"""
from __future__ import annotations

import logging
import re
from typing import Dict, List, Optional, Tuple

from .. import period_sequence, period_type_util
from ..html_support import HtmlExtractionSupport
from ..model import CompanyConfig, FinancialTable, Segment, TableRow
from .segments_as_columns_multiperiod_html import (
    _PERIOD_GROUP_RE, _YEAR_RE, _clean, _normalize_months,
)

logger = logging.getLogger(__name__)

_TOTAL_RE = re.compile(r"^(total|consolidated|合计|总计)$", re.IGNORECASE)
_SEGMENT_SUBTOTAL_RE = re.compile(r"^(segment total|分部合计|小计)$", re.IGNORECASE)
_DASH_RE = re.compile(r"^[—–\-−]+$")


class SegmentsAsRowsMultiPeriodHtmlHandler:
    """自识别 handler：分部作行 + 表内多期间分组 + 取 Total 列。"""

    priority_value = 230  # 早于 SegmentsAsColumnsMultiPeriod(240)，避免互相抢

    def __init__(self, support: HtmlExtractionSupport):
        self.support = support

    def priority(self) -> int:
        return self.priority_value

    def supports(self, table: FinancialTable, cfg: Optional[CompanyConfig]) -> bool:
        if cfg is None or not cfg.segments:
            return False
        if (cfg.tableMode or "").upper() == "MULTI_METRIC":
            return False
        header_idx, total_col = self._find_header(table)
        if header_idx < 0 or total_col is None:
            return False
        groups = self._period_groups(table, header_idx)
        if not groups:
            return False
        rows = table.getRows()
        # 至少有一个分部行（自身带数值或后随 Segment total 子行）
        for g in groups:
            end = groups[groups.index(g) + 1] if groups.index(g) + 1 < len(groups) else len(rows)
            if self._segment_rows(rows[g + 1:end], cfg, total_col):
                return True
        return False

    def apply(self, table: FinancialTable, cfg: CompanyConfig,
              sink: Dict[str, Segment]) -> int:
        header_idx, total_col = self._find_header(table)
        if header_idx < 0 or total_col is None:
            return 0
        rows = table.getRows()
        groups = self._period_groups(table, header_idx)
        fyem = int(getattr(cfg, "fiscalYearEndMonth", 12) or 12)
        hits = 0
        for gi, group_row in enumerate(groups):
            period = self._period_of(rows[group_row].getLabel(), fyem)
            if not period:
                continue
            end = groups[gi + 1] if gi + 1 < len(groups) else len(rows)
            seg_rows = self._segment_rows(rows[group_row + 1:end], cfg, total_col)
            for seg_code, value_row in seg_rows:
                segment = self.support.getOrCreateSegment(sink, cfg, seg_code)
                # 该表只有 REVENUE 一种口径；从配置映射规则取标准 code
                metric_code = self._revenue_metric(cfg)
                self.support.addMetric(segment, metric_code, period, value_row[0],
                                       table, cfg.defaultUnit)
                hits += 1
        return hits

    # --- helpers ---------------------------------------------------------------

    def _find_header(self, table: FinancialTable) -> Tuple[int, Optional[int]]:
        """找到含 Total 列的表头行，返回 (row_idx, total_numeric_position)。

        数据行因 '$' 与空串交错，cell 下标与表头不对齐；改用「Total 在表头非空列
        中的位置」对应「数据行数值序列中的位置」。
        """
        for idx, row in enumerate(table.getRows()[:4]):
            cells = row.getCells() or []
            nonempty = [_clean(c.getText()) for c in cells if _clean(c.getText())]
            for pos, txt in enumerate(nonempty):
                if _TOTAL_RE.match(txt):
                    return idx, pos
        return -1, None

    def _period_groups(self, table: FinancialTable, header_idx: int) -> List[int]:
        out = []
        for idx, row in enumerate(table.getRows()):
            if idx <= header_idx:
                continue
            label = _clean(row.getLabel())
            if not label or not _PERIOD_GROUP_RE.search(label):
                continue
            if any(c is not None and (c.getText() or "").strip() for c in (row.getCells() or [])):
                continue
            out.append(idx)
        return out

    def _segment_rows(self, rows: List[TableRow], cfg: CompanyConfig,
                      total_col: int) -> List[Tuple[str, Tuple[float, object]]]:
        """返回 [(segmentCode, (total_value, row))]。"""
        names: Dict[str, str] = {}
        for sc in cfg.segments or []:
            if not sc.segmentCode:
                continue
            for name in [sc.segmentCode, sc.segmentName] + list(sc.aliases or []):
                if name:
                    names[_clean(name).lower()] = sc.segmentCode
        out = []
        for ri, row in enumerate(rows):
            label = _clean(row.getLabel()).lower()
            code = names.get(label)
            if not code:
                continue
            cells = row.getCells() or []
            value = self._cell_value(cells, total_col)
            if value is not None:
                out.append((code, (value, row)))
                continue
            # 标题行(cells空)：找紧随其后的 Segment total 子行
            for sub in rows[ri + 1:]:
                sub_label = _clean(sub.getLabel()).lower()
                if sub_label in names:  # 遇到下一个分部标题，停止
                    break
                if _SEGMENT_SUBTOTAL_RE.match(sub_label):
                    sub_val = self._cell_value(sub.getCells() or [], total_col)
                    if sub_val is not None:
                        out.append((code, (sub_val, sub)))
                    break
        return out

    @staticmethod
    def _cell_value(cells: List, total_pos: int) -> Optional[float]:
        """取数据行第 total_pos 个「列值」（对应表头 Total 列）。

        数据行每列可能是数值、破折号占位（—，记 0）、$ / 空串间隔。把数值与
        破折号都当作一列，跳过 $ 与空串，才能与表头非空列一一对应。
        """
        nums: List[float] = []
        for c in cells or []:
            if c is None or not c.isNumeric():
                txt_dash = (c.getText() or "").strip() if c is not None else ""
                if _DASH_RE.match(txt_dash):
                    nums.append(0.0)
                continue
            txt = c.getText() or ""
            if "%" in txt:
                continue
            nums.append(c.getNumericValue())
        if total_pos >= len(nums):
            return None
        return nums[total_pos]

    def _period_of(self, label: Optional[str], fyem: int) -> Optional[str]:
        text = _normalize_months(_clean(label).lower())
        m = _YEAR_RE.search(text)
        if not m:
            return None
        year = int(m.group(1))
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
        if suffix in ("QTD6", "QTD9", "FY") and mon:
            eff_mon = period_type_util.effective_period_month(text, mon)
            year = period_sequence._fiscal_year(year, period_sequence.MONTH_NUM[eff_mon], fyem)
        return f"{year}{suffix}"

    @staticmethod
    def _revenue_metric(cfg: CompanyConfig) -> str:
        for rule in cfg.metricMappingRules or []:
            if rule.standardMetricCode and rule.rawMetricNames:
                return rule.standardMetricCode
        return "REVENUE"
