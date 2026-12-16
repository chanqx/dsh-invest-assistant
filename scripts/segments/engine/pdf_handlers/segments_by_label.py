# -*- coding: utf-8 -*-
"""SegmentsByLabelHandler：行=分部、列=期间，但分部按**行标签**归属。

港股 MD&A「按業務線劃分的收入 / 收入成本」表一行一个分部，同一张表里还混着
"總收入"、合计行与更细的明细行（遊戲運營 / 網絡遊戲 / 付費遊戲 / 其他）：行序
不可靠（不同公司、不同年份行数不同），只能靠行标签匹配配置里的
segmentName / aliases。因此本 handler 与 SegmentsAsRowsHandler 的差别是：

  1. 不按行序取第 i 个 segmentCodes[i]，而是逐行把标签归一化后查表；
  2. 同一分部只取第一次命中的行（后续明细行即使别名更宽泛也丢弃）；
  3. 必须命中 totalLabelAliases 指定的合计行（如有配置），且各分部之和等于合计，
     否则返回 0 表示"这张表不是本 mapping 要的那张"。同一页常并列多张同形表
     （如年报同一页既有"按總額/淨額確認的收入"表又有收入成本表），行标签与合计
     行名称是唯一可靠的区分依据。
"""
from __future__ import annotations

import re
import unicodedata
from typing import Dict, List, Optional

from ..model import Layout, Segment
from ..pdf_layout_handler import PdfLayoutHandler
from ..pdf_support import PdfExtractionSupport

_PARENTHETICAL = re.compile(r"[（(][^）)]*[）)]")


def normalize_label(text: Optional[str]) -> str:
    """归一化行标签：全角转半角、去掉括号注释与所有空白。

    PDF 首行标签常被表头文字污染，形如
    ``（未經審核） （人民幣千元，百分比除外） 遊戲``；TapTap 也会被拆成
    ``T apTap平台``。去掉括号内容与空白后即可与配置里的分部名对齐。
    """
    t = unicodedata.normalize("NFKC", text or "")
    t = _PARENTHETICAL.sub("", t)
    t = re.sub(r"[\s\u3000]+", "", t)
    t = t.strip("＊*:：·")
    return t


def _segment_labels(companyConfig) -> Dict[str, str]:
    """归一化标签 → 分部 code。尾部"分部"视为装饰，可省。"""
    out: Dict[str, str] = {}
    if companyConfig is None or not companyConfig.segments:
        return out
    for sc in companyConfig.segments:
        if not sc.segmentCode:
            continue
        names = [sc.segmentName] + list(sc.aliases or [])
        for name in names:
            key = normalize_label(name)
            if not key:
                continue
            out.setdefault(key, sc.segmentCode)
            stripped = re.sub(r"(分部|segment)$", "", key, flags=re.IGNORECASE)
            if stripped and stripped != key:
                out.setdefault(stripped, sc.segmentCode)
    return out


class SegmentsByLabelHandler(PdfLayoutHandler):
    def __init__(self, support: PdfExtractionSupport):
        self.support = support

    def layout(self) -> Layout:
        return Layout.SEGMENTS_BY_LABEL

    def apply(self, mapping, data_rows: List[List[str]],
              table_id: str, currency: str, unit: str,
              context, sink: Dict[str, Segment]) -> int:
        segment_codes = mapping.segmentCodes
        period_codes = mapping.periodCodesByColumn
        metric_code = mapping.metricCode
        if not segment_codes or not period_codes or not metric_code:
            return 0
        expected_cols = len(period_codes)
        labels = _segment_labels(self.support.companyConfig)
        if not labels:
            return 0
        wanted = [c for c in segment_codes if not self.support.isSkipColumn(c)]
        if not wanted:
            return 0

        resolved_periods = [context.resolvePeriod(c) for c in period_codes]
        total_aliases = {normalize_label(a) for a in (mapping.totalLabelAliases or []) if a}

        matched: Dict[str, List[str]] = {}
        totals: Dict[str, List[str]] = {}
        for row in data_rows:
            if len(row) != 1 + expected_cols:
                continue
            if self.support.parseNumber(row[0]) is not None:
                continue  # 首列必须是标签
            label = normalize_label(row[0])
            if not label:
                continue
            if total_aliases and label in total_aliases:
                totals.setdefault(label, row)
                continue
            seg_code = labels.get(label)
            if seg_code and seg_code in wanted and seg_code not in matched:
                matched[seg_code] = row

        expected_rows = mapping.rowCount or len(wanted)
        if len(matched) != expected_rows:
            return 0
        if total_aliases:
            if not totals:
                return 0
            if not self._totals_agree(matched, next(iter(totals.values())), expected_cols,
                                      resolved_periods):
                return 0

        produced = 0
        for seg_code, row in matched.items():
            for col in range(expected_cols):
                period = resolved_periods[col]
                if not period:
                    continue
                value = self.support.parseNumber(row[col + 1])
                if value is None:
                    continue
                self.support.addMetric(sink, seg_code, metric_code, period, value,
                                       table_id, currency, unit)
                produced += 1
        return produced

    def _totals_agree(self, matched: Dict[str, List[str]], total_row: List[str],
                      expected_cols: int, resolved_periods: List[str]) -> bool:
        """各分部之和必须等于合计行（容差 0.5%），否则这张表不是本 mapping 要的。"""
        checked = 0
        for col in range(expected_cols):
            if not resolved_periods[col]:
                continue
            total = self.support.parseNumber(total_row[col + 1])
            if total is None:
                continue
            values = [self.support.parseNumber(row[col + 1]) for row in matched.values()]
            present = [abs(v) for v in values if v is not None]
            if len(present) < len(matched):
                return False
            if abs(sum(present) - abs(total)) > max(1.0, abs(total) * 0.005):
                return False
            checked += 1
        return checked > 0
