# -*- coding: utf-8 -*-
"""回归测试：HTML「分部作行 + 多期间分组 + 取 Total 列」分部表解析（OXY 式）。

覆盖 OXY 那种分部表：表头 cells 是地理维度（United States/International/
Eliminations/Total），分部名在行 label（Oil and gas 为标题行 + Segment total
子行；Midstream and marketing 直接带数值），期间短语在独立分隔行，数据行以
'$'、空串和破折号(—)交错。

运行：python -m unittest discover -s tests/python -p 'test_segments_as_rows_multiperiod_html.py' -v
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
from engine.handlers.segments_as_rows_multiperiod_html import (  # noqa: E402
    SegmentsAsRowsMultiPeriodHtmlHandler,
)


def _cfg():
    return CompanyConfig(
        companyCode='OXY',
        segments=[
            SegmentConfig(segmentCode='OIL_AND_GAS', segmentName='Oil and gas',
                          aliases=['Oil and gas']),
            SegmentConfig(segmentCode='MIDSTREAM', segmentName='Midstream and marketing',
                          aliases=['Midstream and marketing']),
        ],
        metricMappingRules=[
            MetricMappingRule(standardMetricCode='REVENUE', rawMetricNames=['Net sales']),
        ],
        fiscalYearEndMonth=12,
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


class SegmentsAsRowsMultiPeriodTest(unittest.TestCase):
    def setUp(self):
        self.handler = SegmentsAsRowsMultiPeriodHtmlHandler(HtmlExtractionSupport(MetricMapper()))

    def test_total_column_with_dash_placeholder_and_segment_subtotal(self):
        t = _table([
            _row('millions', ['United States', 'International', 'Eliminations', 'Total']),
            _row('Three months ended September 30, 2026', ['']),
            _row('Oil and gas', ['']),
            _row('Oil', ['$', '4,697', '', '$', '814', '', '$', '—', '', '$', '5,511', '']),
            _row('Segment total', ['$', '5,617', '', '$', '1,008', '', '$', '—', '', '$', '6,625', '']),
            _row('Midstream and marketing',
                 ['$', '112', '', '$', '475', '', '$', '—', '', '$', '587', '']),
        ])
        self.assertTrue(self.handler.supports(t, _cfg()))
        sink = {}
        hits = self.handler.apply(t, _cfg(), sink)
        self.assertGreater(hits, 0)
        self.assertEqual(sink['OIL_AND_GAS'].getMetric('REVENUE', '2026Q3').value, 6625.0)
        self.assertEqual(sink['MIDSTREAM'].getMetric('REVENUE', '2026Q3').value, 587.0)

    def test_nine_months_group(self):
        t = _table([
            _row('millions', ['United States', 'International', 'Eliminations', 'Total']),
            _row('Nine months ended September 30, 2026', ['']),
            _row('Oil and gas', ['']),
            _row('Segment total', ['$', '15,855', '', '$', '2,861', '', '$', '—', '', '$', '18,716', '']),
            _row('Midstream and marketing',
                 ['$', '387', '', '$', '1,016', '', '$', '—', '', '$', '1,403', '']),
        ])
        sink = {}
        self.handler.apply(t, _cfg(), sink)
        self.assertEqual(sink['OIL_AND_GAS'].getMetric('REVENUE', '2026QTD9').value, 18716.0)


if __name__ == '__main__':
    unittest.main()
