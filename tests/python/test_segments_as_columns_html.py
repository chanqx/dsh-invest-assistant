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

    # --- Toyota-style layout: padded columns, period from surrounding text ---------

    def _toyota_cfg(self):
        return CompanyConfig(
            companyCode='TM',
            defaultUnit='million',
            fiscalYearEndMonth=3,
            segments=[
                SegmentConfig(segmentCode='automotive_operations', segmentName='Automotive operations', aliases=['Automotive']),
                SegmentConfig(segmentCode='financial_services_operations', segmentName='Financial services operations', aliases=['Financial services']),
                SegmentConfig(segmentCode='all_other_operations', segmentName='All other operations', aliases=['All other']),
            ],
            metricMappingRules=[
                MetricMappingRule(standardMetricCode='EXTERNAL_REVENUE', rawMetricNames=['Revenues from external customers']),
                MetricMappingRule(standardMetricCode='OPERATING_INCOME', rawMetricNames=['Operating income']),
                MetricMappingRule(standardMetricCode='REVENUE', rawMetricNames=['Total']),
            ],
        )

    @staticmethod
    def _toyota_table(period):
        """Toyota 20-F shape: 15 header cells with spacer cells, 20 data cells."""
        def row(label, texts):
            r = TableRow()
            r.label = label
            for txt in texts:
                r.addCell(TableCell(txt))
            return r

        t = FinancialTable()
        t.tableId = 'tm0'
        t.period = period
        t.rows.append(row('', ['', 'Yen in millions', '']))
        t.rows.append(row('', ['', 'Automotive', '', '', 'Financial services', '', '', 'All other', '', '',
                               'Inter-segment Elimination/ Unallocated Amount', '', '', 'Consolidated', '']))
        t.rows.append(row('Sales revenues', [''] * 20))
        # Sub-row: only the Automotive column is filled -> not a segment metric.
        t.rows.append(row('Revenues from external customers Vehicles',
                          ['', '', '38,847,899', '', '', '', '—', '', '', '', '—', '', '', '', '—', '', '', '', '', '']))
        t.rows.append(row('Total revenues from external customers',
                          ['', '', '45,201,924', '', '', '', '4,819,003', '', '', '', '664,026', '', '', '', '—', '', '', '', '50,684,952', '']))
        t.rows.append(row('Operating income',
                          ['', '', '2,777,049', '', '', '', '851,722', '', '', '', '132,079', '', '', '', '5,366', '', '', '', '3,766,216', '']))
        return t

    def test_padded_columns_take_period_from_table_hint(self):
        t = self._toyota_table('year ended march 31 2026')
        cfg = self._toyota_cfg()
        self.assertTrue(self.handler.supports(t, cfg))
        sink = {}
        hits = self.handler.apply(t, cfg, sink)
        self.assertGreater(hits, 0)
        auto = sink['automotive_operations']
        fin = sink['financial_services_operations']
        other = sink['all_other_operations']
        # The "Vehicles" sub-row (38,847,899) must not win over the total external revenue.
        self.assertEqual(auto.getMetric('EXTERNAL_REVENUE', '2026FY').value, 45201924.0)
        self.assertEqual(auto.getMetric('OPERATING_INCOME', '2026FY').value, 2777049.0)
        self.assertEqual(fin.getMetric('EXTERNAL_REVENUE', '2026FY').value, 4819003.0)
        self.assertEqual(fin.getMetric('OPERATING_INCOME', '2026FY').value, 851722.0)
        self.assertEqual(other.getMetric('EXTERNAL_REVENUE', '2026FY').value, 664026.0)
        self.assertEqual(other.getMetric('OPERATING_INCOME', '2026FY').value, 132079.0)

    def test_first_half_phrase_emits_h1_period(self):
        t = self._toyota_table('first half ended september 30 2025')
        cfg = self._toyota_cfg()
        sink = {}
        self.handler.apply(t, cfg, sink)
        self.assertEqual(
            sink['financial_services_operations'].getMetric('EXTERNAL_REVENUE', '2026H1').value, 4819003.0
        )
        self.assertIsNone(sink['financial_services_operations'].getMetric('EXTERNAL_REVENUE', '2025H1'))

    def test_six_months_phrase_stays_qtd6(self):
        t = self._toyota_table('six months ended september 30 2025')
        cfg = self._toyota_cfg()
        sink = {}
        self.handler.apply(t, cfg, sink)
        self.assertEqual(
            sink['financial_services_operations'].getMetric('EXTERNAL_REVENUE', '2026QTD6').value, 4819003.0
        )


if __name__ == '__main__':
    unittest.main()
