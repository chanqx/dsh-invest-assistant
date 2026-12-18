# -*- coding: utf-8 -*-
"""分部作列 + 表内多期间分组的 HTML 分部表 handler（NVDA 式）。

与 SegmentsAsColumnsHtmlHandler（一表一期间，MU 式）不同，这类表把多个期间塞在
同一张表里，用独立的"期间分组行"分隔，每组下面挂同一批指标行::

    [空/millions]    | Compute & Networking | Graphics | Total   <- 表头：分部列
    Three Months Ended Jul 26, 2026                               <- 期间分组行
    Revenue          | $88,299 | $7,922 | $96,221
    Operating income | $62,696 | $3,899 | $66,595
    Six Months Ended Jul 26, 2026                                 <- 另一个期间分组
    Revenue          | ...

表头非空 cells 的顺序 = 数据行数值的顺序（含 Total/All Other 校验列），因此按
表头列标签在数据行数值序列里的位置取配置分部对应的值。期间从分组行 label 解析
（复用 period_sequence/period_type_util），得到 Qn / QTD6 / QTD9 / FY。
"""
from __future__ import annotations

import logging
import re
from typing import Dict, List, Optional, Tuple

from .. import period_sequence, period_type_util
from ..html_support import HtmlExtractionSupport
from ..model import CompanyConfig, FinancialTable, Segment, TableRow

logger = logging.getLogger(__name__)

_PERIOD_GROUP_RE = re.compile(
    r"(three|six|nine|twelve)\s+months?\s+ended|quarter\s+ended|"
    r"(fiscal\s+)?year\s+ended|half\s+year",
    re.IGNORECASE,
)
_YEAR_RE = re.compile(r"\b(20\d{2})\b")

# NVDA 财报用缩写月份（Jul/Jan/...），而 period_sequence._find_month 只认全名。
# 这里把缩写归一成全名，再交给共享的期间解析逻辑，避免改动全局工具影响其他调用方。
_MONTH_ABBR = {
    "jan": "january", "feb": "february", "mar": "march", "apr": "april",
    "jun": "june", "jul": "july", "aug": "august", "sep": "september",
    "oct": "october", "nov": "november", "dec": "december",
}
_MONTH_RE = re.compile(
    r"\b(january|february|march|april|may|june|july|august|september|"
    r"october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)\b",
    re.IGNORECASE,
)


def _normalize_months(text: str) -> str:
    def repl(m):
        name = m.group(1).lower()
        return _MONTH_ABBR.get(name, name)
    return _MONTH_RE.sub(repl, text)


def _clean(text: Optional[str]) -> str:
    return (text or "").replace("\u200b", "").replace("\xa0", " ").strip()


class SegmentsAsColumnsMultiPeriodHtmlHandler:
    """自识别 handler：分部作列 + 表内多期间分组。"""

    priority_value = 240  # 早于 MU 一表一期间 handler(250) 与 SegmentBlocks(300)

    def __init__(self, support: HtmlExtractionSupport):
        self.support = support

    def priority(self) -> int:
        return self.priority_value

    def supports(self, table: FinancialTable, cfg: Optional[CompanyConfig]) -> bool:
        if cfg is None or not cfg.segments:
            return False
        if (cfg.tableMode or "").upper() == "MULTI_METRIC":
            return False
        header_idx, _, _ = self._find_header(table, cfg)
        if header_idx < 0:
            return False
        groups = self._period_groups(table, header_idx)
        if not groups:
            return False
        return any(self._metric_of(row, cfg) for row in table.getRows()[groups[0] + 1:])

    def apply(self, table: FinancialTable, cfg: CompanyConfig,
              sink: Dict[str, Segment]) -> int:
        header_idx, labels, seg_by_col = self._find_header(table, cfg)
        if header_idx < 0 or not seg_by_col:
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
            for row in rows[group_row + 1:end]:
                # 遇到下一个表头行（重复的分部列）则停止本组
                if self._is_repeat_header(row, cfg):
                    break
                metric_code = self._metric_of(row, cfg)
                if metric_code is None:
                    continue
                nums = self._numbers(row)
                if len(nums) < len(labels):
                    continue
                for col_idx, seg_code in seg_by_col.items():
                    if col_idx >= len(nums):
                        continue
                    segment = self.support.getOrCreateSegment(sink, cfg, seg_code)
                    self.support.addMetric(segment, metric_code, period, nums[col_idx],
                                           table, cfg.defaultUnit)
                    hits += 1
        return hits

    # --- helpers ---------------------------------------------------------------

    def _segment_names(self, cfg: CompanyConfig) -> Dict[str, str]:
        out: Dict[str, str] = {}
        for sc in cfg.segments or []:
            if not sc.segmentCode:
                continue
            for name in [sc.segmentCode, sc.segmentName] + list(sc.aliases or []):
                if name:
                    out[_clean(name).lower()] = sc.segmentCode
        return out

    def _find_header(self, table: FinancialTable,
                     cfg: CompanyConfig) -> Tuple[int, List[str], Dict[int, str]]:
        """Return (row_idx, non-empty column labels, {col_idx: segmentCode})."""
        names = self._segment_names(cfg)
        for idx, row in enumerate(table.getRows()[:4]):
            cells = row.getCells() or []
            labels = [_clean(c.getText()) for c in cells]
            found: Dict[int, str] = {}
            for ci, lab in enumerate(labels):
                code = names.get(lab.lower())
                if code and code not in found.values():
                    found[ci] = code
            if len(found) >= 2:
                nonempty = [lab for lab in labels if lab]
                # col_idx in `found` indexes into the full cell list; map to the
                # position of that label among non-empty labels (numbers sequence).
                pos_map: Dict[str, int] = {}
                for pos, lab in enumerate(nonempty):
                    pos_map.setdefault(lab.lower(), pos)
                seg_by_pos: Dict[int, str] = {}
                for ci, code in found.items():
                    lab = labels[ci].lower()
                    if lab in pos_map:
                        seg_by_pos[pos_map[lab]] = code
                if len(seg_by_pos) >= 2:
                    return idx, nonempty, seg_by_pos
        return -1, [], {}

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

    def _is_repeat_header(self, row: TableRow, cfg: CompanyConfig) -> bool:
        names = self._segment_names(cfg)
        hits = sum(1 for c in (row.getCells() or []) if _clean(c.getText()).lower() in names)
        return hits >= 2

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
        if suffix in ("Q1", "Q2", "Q3", "Q4"):
            mon = period_sequence._find_month(text)
            if not mon:
                return None
            eff_mon = period_type_util.effective_period_month(text, mon)
            fy = period_sequence._fiscal_year(year, period_sequence.MONTH_NUM[eff_mon], fyem)
            return f"{fy}{m2q[eff_mon]}"
        # QTD6/QTD9/FY 都要按财年结束月归一到同一个财年标签，否则派生 Q4=FY−QTD9
        # 会跨财年相减（NVDA FY 结束于 1 月：2026-08-26 的 QTD6 属 FY2027，而
        # "Year Ended Jan 25, 2026" 的 FY 属 FY2026，标签不一致则 Q4 为负）。
        if suffix in ("QTD6", "QTD9", "FY"):
            mon = period_sequence._find_month(text)
            if mon:
                eff_mon = period_type_util.effective_period_month(text, mon)
                year = period_sequence._fiscal_year(year, period_sequence.MONTH_NUM[eff_mon], fyem)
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

    @staticmethod
    def _numbers(row: TableRow) -> List[float]:
        out: List[float] = []
        cells = row.getCells() or []
        for idx, c in enumerate(cells):
            if c is None or not c.isNumeric():
                continue
            txt = c.getText() or ""
            if "%" in txt:
                continue
            if idx + 1 < len(cells) and _clean(cells[idx + 1].getText()) == "%":
                continue
            out.append(c.getNumericValue())
        return out
