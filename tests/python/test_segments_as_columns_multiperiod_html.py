# -*- coding: utf-8 -*-
"""回归测试：HTML「分部作列 + 表内多期间分组」分部表解析（NVDA 式）。

覆盖 NVDA 那种 10-Q/10-K 分部表：表头 cells 是分部名（label 空），
期间短语在独立分隔行 label，同一表内挂多个期间分组，每组下面是各分部数值。
使用缩写月份（Jul/Jan）；财年结束月=1。

运行：python -m unittest discover -s tests/python -p 'test_segments_as_columns_multiperiod_html.py' -v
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
from engine.handlers.segments_as_columns_multiperiod_html import (  # noqa: E402
    SegmentsAsColumnsMultiPeriodHtmlHandler,
)


def _cfg():
    return CompanyConfig(
        companyCode='NVDA',
        segments=[
            SegmentConfig(segmentCode='CN', segmentName='Compute & Networking',
                          aliases=['Compute & Networking']),
            SegmentConfig(segmentCode='GFX', segmentName='Graphics', aliases=['Graphics']),
        ],
        metricMappingRules=[
            MetricMappingRule(standardMetricCode='REVENUE', rawMetricNames=['Revenue']),
        ],
        fiscalYearEndMonth=1,
    )


def _row(label, cells):
    r = TableRow()
    r.label = label
    for t in cells:
        r.addCell(TableCell(t))
    return r


def _table(rows):
    t = FinancialTable()
    t.tableId = 't0'
    t.rows.extend(rows)
    return t


class SegmentsAsColumnsMultiPeriodTest(unittest.TestCase):
    def test_multi_period_groups_and_abbreviated_months(self):
        t = _table([
            _row('', ['Compute & Networking', 'Graphics', 'Total']),
            _row('(In millions)', ['']),
            _row('Three Months Ended Jul 26, 2026', ['']),
            _row('Revenue', ['$', '88,299', '', '$', '7,922', '', '$', '96,221', '']),
            _row('Six Months Ended Jul 26, 2026', ['']),
            _row('Revenue', ['$', '162,850', '', '$', '14,987', '', '$', '177,837', '']),
        ])
        h = SegmentsAsColumnsMultiPeriodHtmlHandler(HtmlExtractionSupport(MetricMapper()))
        self.assertTrue(h.supports(t, _cfg()))
        sink = {}
        hits = h.apply(t, _cfg(), sink)
        self.assertGreater(hits, 0)
        # 缩写月份 Jul 2026 + FY 结束月=1 -> FY2027 Q2
        self.assertEqual(sink['CN'].getMetric('REVENUE', '2027Q2').value, 88299.0)
        self.assertEqual(sink['GFX'].getMetric('REVENUE', '2027Q2').value, 7922.0)
        # Total 列不在配置里，不应生成 segment
        self.assertEqual(len(sink), 2)

    def test_annual_year_ended_abbreviated_month(self):
        t = _table([
            _row('', ['Compute & Networking', 'Graphics', 'Total']),
            _row('Year Ended Jan 25, 2026', ['']),
            _row('Revenue', ['$', '193,479', '', '$', '22,459', '', '$', '215,938', '']),
        ])
        h = SegmentsAsColumnsMultiPeriodHtmlHandler(HtmlExtractionSupport(MetricMapper()))
        sink = {}
        h.apply(t, _cfg(), sink)
        self.assertEqual(sink['CN'].getMetric('REVENUE', '2026FY').value, 193479.0)


if __name__ == '__main__':
    unittest.main()
