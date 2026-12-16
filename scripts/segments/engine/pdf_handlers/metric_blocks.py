# -*- coding: utf-8 -*-
"""MetricBlocksHandler：一张表内按「区块头」切换指标、区块内按行顺序归属分部（MULTI_METRIC）。

港股季度业绩公告常见单表多指标布局，例如网易（09999）分部表::

    淨收入: 遊戲及相關增值服務   23,327,508  25,022,788  22,937,367 ...
    有道                          1,628,524   1,466,861   1,428,803 ...
    ...
    淨收入合計                   28,358,625  30,106,546  27,852,400 ...
    營業成本: 遊戲及相關增值服務  (7,151,130) (5,973,965) (5,884,092) ...
    ...
    毛利潤: 遊戲及相關增值服務   16,176,378  19,048,823  17,053,275 ...

收入 / 成本 / 毛利三个指标共用同一张表，单一 mapping 无法承载（历史实现靠
「一个 mapping 独占消费一张表」绕开）。本 handler 按配置声明的区块头关键字切换
当前指标，区块内按 segmentCodesByRow 的顺序把行归属到分部。

区块终止条件：碰到合计行（合計/合计/Total）或另一个区块头；行数超过
segmentCodesByRow 长度后剩余行忽略。命中合计行时用合计值校验该区块，
校验不过则整体放弃（返回 0），避免把错位数据写进 sink。
"""
from __future__ import annotations

import logging
import re
from typing import Dict, List, Optional, Tuple

from ..model import Layout, Segment
from ..pdf_layout_handler import PdfLayoutHandler
from ..pdf_support import PdfExtractionSupport

logger = logging.getLogger(__name__)

# 合计行标记：命中即视为当前区块结束（取值仅用于校验）
_TOTAL_MARKERS = ("合計", "合计", "總計", "总计", "total", "subtotal")


def _normalize(label: str) -> str:
    """去除零宽字符与脚注角标，用于关键字比较。"""
    text = (label or "").replace("\u200b", "").replace("\xa0", " ").strip()
    return re.sub(r"\s*[(（]\s*\d+\s*[)）]\s*$", "", text).strip()


def _is_total_label(label: str) -> bool:
    lower = _normalize(label).lower()
    if not lower:
        return False
    return any(m in lower for m in _TOTAL_MARKERS)


class MetricBlocksHandler(PdfLayoutHandler):
    def __init__(self, support: PdfExtractionSupport):
        self.support = support

    def layout(self) -> Layout:
        return Layout.METRIC_BLOCKS

    def apply(self, mapping, data_rows: List[List[str]],
              table_id: str, currency: str, unit: str,
              context, sink: Dict[str, Segment]) -> int:
        cfg = self.support.companyConfig
        blocks = list(getattr(cfg, "metricBlocks", None) or [])
        seg_rows = list(getattr(cfg, "segmentCodesByRow", None) or [])
        if not blocks or not seg_rows:
            return 0

        # 取值列：periodCodesByColumn 中非空项（09999 只取「本季」列）
        col_specs: List[Tuple[int, str]] = []
        for idx, code in enumerate(mapping.periodCodesByColumn or []):
            if not code:
                continue
            period = context.resolvePeriod(code)
            if period:
                col_specs.append((idx, period))
        if not col_specs:
            return 0

        expected_cols = (1 + mapping.columnCount) if mapping.columnCount else 0

        # (segmentCode, metricCode, period) -> value
        values: Dict[Tuple[str, str, str], float] = {}
        # (metricCode, period) -> 合计值
        totals: Dict[Tuple[str, str], float] = {}
        block_hits: Dict[str, int] = {}

        current: Optional[str] = None
        negate = False
        pos = 0
        for row in data_rows:
            if expected_cols and len(row) != expected_cols:
                continue
            label = _normalize(row[0] if row else "")
            if not label:
                continue
            if self.support.parseNumber(label) is not None:
                continue
            if _is_total_label(label):
                if current is None:
                    continue
                for col_idx, period in col_specs:
                    total_val = self.support.parseNumber(row[col_idx + 1])
                    if total_val is not None:
                        # 合计行与数据行同口径：区块声明 negate 时合计也要取负
                        if negate:
                            total_val = -abs(total_val)
                        totals.setdefault((current, period), total_val)
                current = None
                pos = 0
                continue
            matched = self._match_block(label, blocks)
            if matched is not None:
                current, negate = matched
                pos = 0
                # 区块头行本身可能带第一个分部的数值（如「淨收入: 遊戲及相關增值服務」），
                # 此时它同时是区块内第一行
                self._take_row(row, col_specs, current, 0, seg_rows, values, block_hits, negate)
                pos = 1
                continue
            if current is None:
                continue
            if self._take_row(row, col_specs, current, pos, seg_rows, values, block_hits, negate):
                pos += 1

        if not values:
            return 0
        if len(block_hits) < 2 or len({k[0] for k in values}) < 2:
            # 至少两个指标区块、两个分部才认，避免把零散表误当多指标表
            return 0
        if not self._blocks_cover_same_segments(values):
            # 合并利润表这类"每个区块只有一行"的表在这里被拒绝：
            # 真正的分部多指标表里，各指标区块覆盖的是同一批分部。
            logger.debug("METRIC_BLOCKS block coverage mismatch on %s, layout rejected", table_id)
            return 0
        if not self._totals_consistent(values, totals):
            logger.debug("METRIC_BLOCKS totals mismatch on %s, layout rejected", table_id)
            return 0

        produced = 0
        for (seg_code, metric_code, period), value in values.items():
            self.support.addMetric(sink, seg_code, metric_code, period, value,
                                   table_id, currency, unit)
            produced += 1
        return produced

    # --- helpers ---------------------------------------------------------------

    @staticmethod
    def _match_block(label: str, blocks) -> Optional[Tuple[str, bool]]:
        """区块头必须出现在标签起始处。

        合并利润表里可能出现把「淨收入」拼进表头单元格的情形
        （如「人民幣 人民幣 ... 淨收入」），若用子串匹配整张合并报表会被误当作
        分部多指标表消费掉，因此只认起始匹配。
        """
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
    def _blocks_cover_same_segments(values: Dict[Tuple[str, str, str], float]) -> bool:
        """各指标区块覆盖的分部集合必须一致，且至少 2 个分部。"""
        coverage: Dict[str, set] = {}
        for (seg_code, metric_code, _period) in values:
            coverage.setdefault(metric_code, set()).add(seg_code)
        if not coverage:
            return False
        sets = list(coverage.values())
        first = sets[0]
        if len(first) < 2:
            return False
        return all(s == first for s in sets)

    def _take_row(self, row: List[str], col_specs, metric_code: str, pos: int,
                  seg_rows: List[str], values, block_hits, negate: bool = False) -> bool:
        """把一行按位置归属到分部；返回 True 表示该行被消费（pos 应前进）。"""
        if pos >= len(seg_rows):
            return False
        seg_code = seg_rows[pos]
        got = False
        for col_idx, period in col_specs:
            value = self.support.parseNumber(row[col_idx + 1])
            if value is None:
                continue
            got = True
            if negate:
                # 配置声明该区块在报表里以正数列示，落库统一取负（成本口径）
                value = -abs(value)
            if self.support.isSkipColumn(seg_code):
                continue
            values.setdefault((seg_code, metric_code, period), value)
        if got and not self.support.isSkipColumn(seg_code):
            block_hits[metric_code] = block_hits.get(metric_code, 0) + 1
        return got

    @staticmethod
    def _totals_consistent(values: Dict[Tuple[str, str, str], float],
                           totals: Dict[Tuple[str, str], float]) -> bool:
        """合计行存在时校验「分部之和 = 合计」，对不上说明行归属错位。"""
        for (metric_code, period), total_val in totals.items():
            s = 0.0
            contributors = 0
            for (seg_code, mc, p), v in values.items():
                if mc != metric_code or p != period:
                    continue
                s += v
                contributors += 1
            if contributors < 2:
                continue
            tol = max(1.0, abs(total_val) * 0.005)
            if abs(s - total_val) > tol:
                logger.debug("METRIC_BLOCKS total mismatch: %s %s sum=%.0f total=%.0f",
                             metric_code, period, s, total_val)
                return False
        return True
