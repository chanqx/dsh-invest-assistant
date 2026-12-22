# -*- coding: utf-8 -*-
"""HTML 报告解析编排器：按优先级分派到各 layout handler。"""
from __future__ import annotations

import logging
from typing import Dict, List, Optional

from .data_extractor import DataExtractor
from .handlers.generic_html import GenericHtmlLayoutHandler
from .handlers.metric_blocks_html import MetricBlocksHtmlHandler
from .handlers.segment_blocks import SegmentBlocksHandler
from .handlers.segment_contribution import SegmentContributionHandler
from .handlers.segment_row_period_column import SegmentRowPeriodColumnHandler
from .handlers.segments_as_rows_multiperiod_html import SegmentsAsRowsMultiPeriodHtmlHandler
from .handlers.segments_as_columns_html import SegmentsAsColumnsHtmlHandler
from .handlers.segments_as_columns_multiperiod_html import SegmentsAsColumnsMultiPeriodHtmlHandler
from .html_support import HtmlExtractionSupport
from .model import CompanyConfig, FinancialTable, Segment
from .segment_recognizer import SegmentRecognizer

logger = logging.getLogger(__name__)


class HtmlReportOrchestrator:
    def __init__(self, handlers):
        self.handlers = sorted(handlers, key=lambda h: h.priority())

    @staticmethod
    def standard(support: HtmlExtractionSupport,
                 recognizer: SegmentRecognizer,
                 data_extractor: DataExtractor) -> "HtmlReportOrchestrator":
        return HtmlReportOrchestrator([
            MetricBlocksHtmlHandler(support),
            SegmentContributionHandler(support, recognizer),
            SegmentRowPeriodColumnHandler(support),
            SegmentsAsRowsMultiPeriodHtmlHandler(support),
            SegmentsAsColumnsMultiPeriodHtmlHandler(support),
            SegmentsAsColumnsHtmlHandler(support),
            SegmentBlocksHandler(support),
            GenericHtmlLayoutHandler(data_extractor),
        ])

    def extractFromTables(self, tables: List[FinancialTable],
                          cfg: Optional[CompanyConfig]) -> List[Segment]:
        sink: Dict[str, Segment] = {}
        if not tables:
            return []
        # MULTI_METRIC（一表多指标）模式下只允许声明了 multi_metric_only 的 handler 参与：
        # 其余 handler 会按单指标语义抢走同一张表（历史污染：GenericHtmlLayoutHandler 把
        # 综合收益表当成 OPERATING_INCOME 段），而该模式的匹配本身就要求区块覆盖一致，
        # 不存在需要兜底的场景。
        handlers = self.handlers
        if cfg is not None and (cfg.tableMode or "").upper() == "MULTI_METRIC":
            handlers = [h for h in handlers if getattr(h, "multi_metric_only", False)]
        # Some issuers (Toyota) use segment names as ordinary line items in the
        # consolidated statements / geography tables; the generic fallback would
        # read those as segment data. Their segment tables are covered by the
        # dedicated handlers, so the fallback is opt-out per company.
        if cfg is not None and getattr(cfg, "disableGenericFallback", False):
            handlers = [h for h in handlers if not isinstance(h, GenericHtmlLayoutHandler)]
        for table in tables:
            for handler in handlers:
                if not handler.supports(table, cfg):
                    continue
                hits = handler.apply(table, cfg, sink)
                if hits > 0:
                    logger.debug("Handler %s consumed table %s → +%d metrics",
                                 handler.__class__.__name__,
                                 table.getTableId(), hits)
                    break
        return list(sink.values())
