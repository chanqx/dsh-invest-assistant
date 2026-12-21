# -*- coding: utf-8 -*-
"""SegmentsAsRowsHandler：行=segments、列=periods、单指标（腾讯多周期块）。"""
from __future__ import annotations

import re
from typing import Dict, List

from ..model import Layout, Segment
from ..pdf_layout_handler import PdfLayoutHandler
from ..pdf_support import PdfExtractionSupport


class SegmentsAsRowsHandler(PdfLayoutHandler):
    def __init__(self, support: PdfExtractionSupport):
        self.support = support

    def layout(self) -> Layout:
        return Layout.SEGMENTS_AS_ROWS

    def apply(self, mapping, data_rows: List[List[str]],
              table_id: str, currency: str, unit: str,
              context, sink: Dict[str, Segment]) -> int:
        segment_codes = mapping.segmentCodes
        period_codes = mapping.periodCodesByColumn
        metric_code = mapping.metricCode
        metric_codes = mapping.metricCodesByColumn
        expected_data_cols = mapping.columnCount
        if (not segment_codes or not period_codes
                or (not metric_code and not any(metric_codes)) or expected_data_cols <= 0
                or len(period_codes) != expected_data_cols):
            return 0
        if metric_codes and len(metric_codes) != expected_data_cols:
            return 0

        total_cols = 1 + expected_data_cols
        qualified: List[List[str]] = []
        for row in data_rows:
            if len(row) != total_cols:
                continue
            if self.support.parseNumber(row[0]) is not None:
                continue  # first cell must be a non-numeric label
            valid = True
            for i in range(expected_data_cols):
                code = period_codes[i]
                col_metric = metric_codes[i] if metric_codes else metric_code
                cell = row[i + 1]
                if code is None or code == "" or not col_metric:
                    continue
                if self.support.parseNumber(cell) is None:
                    valid = False
                    break
            if valid:
                qualified.append(row)
        if len(qualified) < len(segment_codes):
            return 0

        selected = qualified
        if metric_codes:
            # 多指标列必须按分部标签选行，不能把无关表的数值按行位置套到分部上。
            selected = []
            used = set()
            for seg_code in segment_codes:
                sc = next((s for s in (self.support.companyConfig.segments if self.support.companyConfig else [])
                           if s.segmentCode == seg_code), None)
                if sc is None:
                    return 0
                names = {self._normalizeLabel(x) for x in ([sc.segmentName, sc.segmentCode] + list(sc.aliases)) if x}
                row_idx = next((i for i, row in enumerate(qualified)
                                if i not in used and self._normalizeLabel(row[0]) in names), None)
                if row_idx is None:
                    return 0
                used.add(row_idx)
                selected.append(qualified[row_idx])
        else:
            total_idx = self.support.lastIndexOfTotal(segment_codes)
            if 0 <= total_idx < len(qualified):
                if not self.support.verifyTotalRow(qualified, total_idx, expected_data_cols,
                                                   1, segment_codes):
                    return 0

        resolved_periods = [context.resolvePeriod(c) for c in period_codes]

        produced = 0
        for row_idx, seg_code in enumerate(segment_codes):
            if self.support.isSkipColumn(seg_code):
                continue
            row_cells = selected[row_idx]
            for col_idx in range(expected_data_cols):
                period = resolved_periods[col_idx]
                col_metric = metric_codes[col_idx] if metric_codes else metric_code
                if not period or not col_metric:
                    continue
                value = self.support.parseNumber(row_cells[col_idx + 1])
                if value is None:
                    continue
                self.support.addMetric(sink, seg_code, col_metric, period, value,
                                       table_id, currency, unit)
                produced += 1
        return produced

    @staticmethod
    def _normalizeLabel(value) -> str:
        return re.sub(r"\s+", "", str(value or "")).lower()
