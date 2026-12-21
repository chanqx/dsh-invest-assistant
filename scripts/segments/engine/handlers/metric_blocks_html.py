# -*- coding: utf-8 -*-
"""MetricBlocksHtmlHandler：HTML 报表的 MULTI_METRIC 模式（区块头切换指标 + 区块内按行归属分部）。

对应 PDF 侧的 MetricBlocksHandler，用于美股 20-F / 6-K 里「Revenues: / Cost of sales: /
Gross profit:」这类区块式分部表，例如理想汽车（LI）::

    Revenues:
      —Vehicle sales                 44,106  120,295  138,538
      —Other sales and services       1,180    3,557    5,922
    Total revenues                      ...
    Cost of sales (1):
      —Vehicle sales                  (35,688) ...
    Total cost of sales                 ...
    Gross profit

只有 tableMode=MULTI_METRIC 的公司配置才会启用；该模式下其它 handler 一律不参与，
避免 GenericHtmlLayoutHandler 把「综合收益表」误识别成 OPERATING_INCOME（历史污染来源）。
"""
from __future__ import annotations

import logging
import re
from typing import Dict, List, Optional

from .. import period_sequence, period_type_util
from ..html_support import HtmlExtractionSupport
from ..model import CompanyConfig, FinancialTable, Segment, TableRow

logger = logging.getLogger(__name__)

_TOTAL_MARKERS = ("total", "subtotal", "合計", "合计", "總計", "总计")


def _normalize(label: str) -> str:
    """去掉零宽字符、脚注角标与起首破折号（「—Vehicle sales」）。"""
    text = (label or "").replace("\u200b", "").replace("\xa0", " ").strip()
    text = text.lstrip("—-–•·").strip()
    return re.sub(r"\s*[(（]\s*\d+\s*[)）]\s*$", "", text).strip()


_SKIP_SEGMENTS = ("total", "subtotal", "skip", "合计", "总计")


def _is_skip_segment(code: str) -> bool:
    """占位分部（用于对齐行列但不应写入数据）。"""
    return (code or "").strip().lower() in _SKIP_SEGMENTS


def _is_total_label(label: str) -> bool:
    lower = _normalize(label).lower()
    if not lower:
        return False
    return any(m in lower for m in _TOTAL_MARKERS)


class MetricBlocksHtmlHandler:
    """区块头切换指标；多指标模式专属，其它模式下 supports() 恒 False。"""

    priority_value = 150
    multi_metric_only = True

    def __init__(self, support: HtmlExtractionSupport):
        self.support = support

    def priority(self) -> int:
        return self.priority_value

    def supports(self, table: FinancialTable, cfg: Optional[CompanyConfig]) -> bool:
        if cfg is None or (cfg.tableMode or "").upper() != "MULTI_METRIC":
            return False
        if not cfg.metricBlocks or not cfg.segmentCodesByRow:
            return False
        return self.support.hasAnyDataRow(table)

    def apply(self, table: FinancialTable, cfg: CompanyConfig,
              sink: Dict[str, Segment]) -> int:
        fyem = int(getattr(cfg, "fiscalYearEndMonth", 12) or 12)
        default_quarter = period_type_util.determinePeriodType(table, fyem) or "Q3"
        # Keep the *original* column index.  A table may have dash/blank cells,
        # spacer columns, percentage columns and a USD column beside its RMB
        # columns; compacting the numeric cells shifts every later period to the
        # wrong year and can silently turn USD amounts into RMB.
        columns = period_sequence._collect_year_columns(table, default_quarter, fyem)
        if not columns:
            return 0
        columns_by_index = {c.columnIdx: c for c in columns}
        currency_by_column = period_sequence.currency_columns(table)
        target_currency = (cfg.defaultCurrency or table.getCurrency() or '').strip().upper()
        # HTML tables do not retain colspans.  In annual tables the date headers
        # and the numeric cells share cell indexes, while some press releases
        # (LI 6-K) use narrower header rows: dates at 1,4,7,10 but amounts at
        # 2,6,10,14.  Preserve the original indexes when they are real columns;
        # otherwise map by document order (never by compacting only one row).
        row_numbers = [(row, self._numbers_by_column(row)) for row in table.getRows()]
        max_numbers = max((len(nums) for _, nums in row_numbers), default=0)
        numeric_indexes = {idx for _, nums in row_numbers if len(nums) == max_numbers for idx, _ in nums}
        indexed_columns = bool(columns_by_index) and set(columns_by_index) <= numeric_indexes

        blocks = list(cfg.metricBlocks or [])
        seg_rows = list(cfg.segmentCodesByRow or [])

        values: Dict[tuple, float] = {}
        block_hits: Dict[str, int] = {}
        current: Optional[str] = None
        negate = False
        pos = 0
        for row in table.getRows():
            label = _normalize(row.getLabel() or "")
            if not label:
                continue
            # 区块头行与合计行通常没有数值（「Revenues:」「Total revenues」），
            # 因此两者必须在"该行是否有数字"的门控之前判定，否则区块永远开启不了。
            if _is_total_label(label):
                current = None
                pos = 0
                continue
            matched = self._match_block(label, blocks)
            if matched is not None:
                # 区块头自带数字说明该指标只有合并口径一行（如 20-F 里的
                # 「Gross profit」），没有分部拆分，不能拿来当分部数据。
                if self._numbers(row):
                    current = None
                    pos = 0
                    continue
                current, negate = matched
                pos = 0
                continue
            if current is None:
                continue
            cells = next((nums for candidate, nums in row_numbers if candidate is row), [])
            if not cells:
                continue
            if indexed_columns:
                cells = [(columns_by_index[idx], value) for idx, value in cells if idx in columns_by_index]
            elif len(cells) == len(columns):
                cells = list(zip(columns, (value for _, value in cells)))
            else:
                # A missing amount in a compressed header layout is ambiguous:
                # skipping the row is safer than shifting later quarters left.
                continue
            if pos >= len(seg_rows):
                # 分部行已全部消费，区块结束：后面的行属于别的口径（营业费用等），
                # 不能继续按位置归属给最后一个分部。
                current = None
                pos = 0
                continue
            seg_code = seg_rows[pos]
            if _is_skip_segment(seg_code):
                pos += 1
                continue
            for column, value in cells:
                period = column.period
                # A dual-currency table labels each amount column.  Never fall
                # back to positional period/value zipping: only the reporting
                # currency configured for the company belongs in this series.
                column_currency = currency_by_column.get(column.columnIdx) or (column.currency or '').upper()
                if column_currency and target_currency and column_currency != target_currency:
                    continue
                if not column_currency and target_currency and (table.getCurrency() or '').upper() != target_currency:
                    continue
                v = value
                if negate:
                    v = -abs(v)
                values.setdefault((seg_code, current, period), v)
            block_hits[current] = block_hits.get(current, 0) + 1
            pos += 1

        if not values or len(block_hits) < 2:
            return 0
        if len({k[0] for k in values}) < 2:
            return 0
        if not self._coverage_ok(values):
            return 0

        # 单位以表自身标注为准（20-F 分部表通常写 "(in thousands)"），
        # 表未标注时才回退到公司配置的 defaultUnit。
        unit = table.getUnit() or cfg.defaultUnit
        produced = 0
        for (seg_code, metric_code, period), value in values.items():
            segment = self.support.getOrCreateSegment(sink, cfg, seg_code)
            self.support.addMetric(segment, metric_code, period, value, table, unit)
            produced += 1
        return produced

    # --- helpers ---------------------------------------------------------------

    @staticmethod
    def _match_block(label: str, blocks):
        """返回 (metricCode, negate)；区块头必须出现在标签起始处。"""
        stripped = label.lower().lstrip()
        for b in blocks:
            code = getattr(b, "metricCode", None)
            if not code:
                continue
            for kw in getattr(b, "keywords", None) or []:
                if kw and stripped.startswith(kw.lower()):
                    return code, bool(getattr(b, "negate", False))
        return None

    @staticmethod
    def _numbers(row: TableRow) -> List[float]:
        out: List[float] = []
        cells = row.getCells()
        if not cells:
            return out
        for idx, c in enumerate(cells):
            if c is None or not c.isNumeric():
                continue
            txt = c.getText() or ""
            if "%" in txt:
                continue
            if idx + 1 < len(cells):
                nxt = cells[idx + 1]
                if nxt is not None and (nxt.getText() or "").strip() == "%":
                    continue
            out.append(c.getNumericValue())
        return out

    @staticmethod
    def _numbers_by_column(row: TableRow) -> List[tuple]:
        """Return (original cell index, numeric value), without closing gaps."""
        out = []
        cells = row.getCells() or []
        for idx, c in enumerate(cells):
            if c is None or not c.isNumeric():
                continue
            if "%" in (c.getText() or ""):
                continue
            if idx + 1 < len(cells):
                nxt = cells[idx + 1]
                if nxt is not None and (nxt.getText() or "").strip() == "%":
                    continue
            out.append((idx, c.getNumericValue()))
        return out

    @staticmethod
    def _coverage_ok(values: Dict[tuple, float]) -> bool:
        coverage: Dict[str, set] = {}
        for (seg_code, metric_code, _p) in values:
            coverage.setdefault(metric_code, set()).add(seg_code)
        if not coverage:
            return False
        sets = list(coverage.values())
        first = sets[0]
        if len(first) < 2:
            return False
        return all(s == first for s in sets)
