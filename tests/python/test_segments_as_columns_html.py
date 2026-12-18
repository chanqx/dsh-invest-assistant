# -*- coding: utf-8 -*-
"""回归测试：HTML「分部作列、指标作行、一表一期间」分部表解析。

覆盖 MU 那种 10-Q/10-K 分部表：表头行 label 是期间短语、cells 是分部名；
数据行 label 是指标名、cells 是各分部数值（夹着 '$' 与空格，每分部占固定物理列数）。

运行：python -m unittest discover -s tests/python -p 'test_segments_as_columns_html.py' -v
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '..', 'scripts', 'segments'))

from engine.html_support import HtmlExtractionSupport  # noqa: E402
from engine.metric_mapper import MetricMapper  # noqa: E402
from engine.model import (  # noqa: E402
    CompanyConfig,
    FinancialTable,
    MetricMappingRule,
    SegmentConfig,
    TableCell,
    TableRow,
)
from engine.handlers.segments_as_columns_html import SegmentsAsColumnsHtmlHandler  # noqa: E402


def _cfg(fy_end_month=9):
    return CompanyConfig(
        companyCode='MU',
        defaultUnit='million',
        fiscalYearEndMonth=fy_end_month,
        segments=[
            SegmentConfig(segmentCode='cmbu', segmentName='CMBU', aliases=['CMBU']),
            SegmentConfig(segmentCode='cdbu', segmentName='CDBU', aliases=['CDBU']),
        ],
        metricMappingRules=[
            MetricMappingRule(standardMetricCode='REVENUE', rawMetricNames=['Revenue']),
            MetricMappingRule(standardMetricCode='OPERATING_INCOME', rawMetricNames=['Operating income']),
        ],
    )


def _table(header_label, segment_names, data_rows):
    """data_rows: list of (metric_label, [[text, ...], ...]) where each inner list is one segment's cells."""
    t = FinancialTable()
    t.tableId = 't0'
    hdr = TableRow()
    hdr.label = header_label
    for name in segment_names:
        hdr.addCell(TableCell(name))
    t.rows.append(hdr)
    for label, groups in data_rows:
        r = TableRow()
        r.label = label
        for group in groups:
            for txt in group:
                r.addCell(TableCell(txt))
        t.rows.append(r)
    return t


class SegmentsAsColumnsHtmlTest(unittest.TestCase):
    def setUp(self):
        self.support = HtmlExtractionSupport(MetricMapper())
        self.handler = SegmentsAsColumnsHtmlHandler(self.support)

    def test_quarter_table_extracts_each_segment(self):
        # Revenue 行每个分部 3 物理列 [$][值][空]；Operating income 行每分部 2 列 [值][空]
        t = _table(
            'Quarter Ended May 28, 2026',
            ['CMBU', 'CDBU', 'All Other'],
            [
                ('Revenue', [['$', '13,769', ''], ['$', '11,524', ''], ['$', '8', '']]),
                ('Operating income', [['$', '10,793'], ['$', '9,519'], ['$', '3']]),
            ],
        )
        cfg = _cfg()
        self.assertTrue(self.handler.supports(t, cfg))
        sink = {}
        hits = self.handler.apply(t, cfg, sink)
        self.assertGreater(hits, 0)
        cmbu = sink['cmbu']
        self.assertEqual(cmbu.getMetric('REVENUE', '2026Q3').value, 13769.0)
        self.assertEqual(cmbu.getMetric('OPERATING_INCOME', '2026Q3').value, 10793.0)
        cdbu = sink['cdbu']
        self.assertEqual(cdbu.getMetric('REVENUE', '2026Q3').value, 11524.0)
        # All Other 不在配置里，不应生成
        self.assertNotIn('allother', sink)

    def test_annual_table_uses_fy_period(self):
        t = _table(
            'For the year ended 2026',
            ['CMBU', 'CDBU'],
            [('Revenue', [['$', '43,085'], ['$', '37,592']])],
        )
        cfg = _cfg()
        sink = {}
        self.handler.apply(t, cfg, sink)
        self.assertEqual(sink['cmbu'].getMetric('REVENUE', '2026FY').value, 43085.0)

    def test_no_period_phrase_is_rejected(self):
        t = _table(
            'Revenue by segment',
            ['CMBU', 'CDBU'],
            [('Revenue', [['$', '43,085'], ['$', '37,592']])],
        )
        self.assertFalse(self.handler.supports(t, _cfg()))


if __name__ == '__main__':
    unittest.main()
