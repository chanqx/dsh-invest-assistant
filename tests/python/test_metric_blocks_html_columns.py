# -*- coding: utf-8 -*-
"""Regression tests for LI-style HTML multi-metric blocks with sparse and dual-currency columns."""
import os
import sys
import unittest
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '..', 'scripts', 'segments'))
from engine.html_support import HtmlExtractionSupport  # noqa: E402
from engine.metric_mapper import MetricMapper  # noqa: E402
from engine.model import (  # noqa: E402
    CompanyConfig, FinancialTable, MetricBlock, SegmentConfig, TableCell, TableRow,
)
from engine.handlers.metric_blocks_html import MetricBlocksHtmlHandler  # noqa: E402

def _row(label, cells):
    r = TableRow()
    r.label = label
    for t in cells:
        r.addCell(TableCell(t))
    return r

def _table():
    t = FinancialTable()
    t.tableId = 'table_69'
    t.reportType = '20-F'
    t.headers = ['For the year ended December 31,']
    t.currency = 'RMB'
    t.unit = 'millions'
    # Odd data columns, blank spacers, percentages after numeric values and a
    # supplementary USD column. A dash in an earlier year must not shift later
    # years left. Some tables show the same data in a larger USD column, which
    # must never be written into an RMB period.
    t.rows.extend([
        _row('', ['', '2021', '', '2022', '', '2023', '', '2024', '', '2025', '', '2025']),
        _row('', ['', 'RMB', '', 'RMB', '', 'RMB', '', 'RMB', '', 'RMB', '', 'USD']),
        _row('Revenues:', ['']),
        _row('—Vehicle sales', ['', '26,128', '', '44,106', '', '120,294', '', '138,538', '', '106,683', '', '15,100']),
        _row('—Other sales and services', ['', '881', '', '1,180', '', '3,556', '', '5,921', '', '5,629', '', '797']),
        _row('Total revenues', ['']),
        _row('Cost of sales:', ['']),
        _row('—Vehicle sales', ['', '(20,755)', '', '(35,688)', '', '(94,482)', '', '(111,121)', '', '(87,591)', '', '(12,394)']),
        _row('—Other sales and services', ['', '(492)', '', '(808)', '', '(1,872)', '', '(3,682)', '', '(3,735)', '', '(528)']),
        _row('Total cost of sales', ['']),
    ])
    return t

def _cfg():
    return CompanyConfig(
        companyCode='LI', defaultCurrency='RMB', defaultUnit='millions',
        tableMode='MULTI_METRIC', fiscalYearEndMonth=12,
        segments=[SegmentConfig(segmentCode='Vehicle', segmentName='Vehicle sales'), SegmentConfig(segmentCode='Other', segmentName='Other sales')],
        metricBlocks=[MetricBlock(keywords=['Revenues', 'Revenue'], metricCode='REVENUE'), MetricBlock(keywords=['Cost of sales'], metricCode='COST_OF_REVENUE')],
        segmentCodesByRow=['Vehicle', 'Other'],
    )

class MetricBlocksHtmlRegressionTest(unittest.TestCase):
    def test_sparse_dash_and_dual_currency_columns_keep_original_periods(self):
        t = _table()
        # A dash replaces the first year of a second table: cells stay sparse.
        t.rows[3] = _row('—Vehicle sales', ['', '—', '', '44,106', '', '120,294', '', '138,538', '', '106,683', '', '15,100'])
        sink = {}
        hits = MetricBlocksHtmlHandler(HtmlExtractionSupport(MetricMapper())).apply(t, _cfg(), sink)
        self.assertGreater(hits, 0)
        self.assertIsNone(sink['Vehicle'].getMetric('REVENUE', '2021FY'))
        self.assertEqual(sink['Vehicle'].getMetric('REVENUE', '2022FY').value, 44106)
        self.assertEqual(sink['Vehicle'].getMetric('REVENUE', '2025FY').value, 106683)
        self.assertEqual(sink['Vehicle'].getMetric('COST_OF_REVENUE', '2025FY').value, -87591)
        self.assertEqual(sink['Other'].getMetric('REVENUE', '2021FY').value, 881)
        self.assertEqual(sink['Other'].getMetric('REVENUE', '2025FY').value, 5629)
        # USD is not fused into RMB or emitted as a spurious later period.
        self.assertEqual(sink['Vehicle'].getMetric('REVENUE', '2026FY'), None)
        self.assertEqual(sink['Vehicle'].getMetric('REVENUE', '2025FY').currency, 'RMB')

    def test_missing_cells_do_not_compact_value_indices(self):
        t = _table()
        t.rows[4] = _row('—Other sales and services', ['', '', '', '', '', '3,556', '', '5,921', '', '', '', ''])
        sink = {}
        MetricBlocksHtmlHandler(HtmlExtractionSupport(MetricMapper())).apply(t, _cfg(), sink)
        self.assertIsNone(sink['Other'].getMetric('REVENUE', '2021FY'))
        self.assertEqual(sink['Other'].getMetric('REVENUE', '2023FY').value, 3556)
        self.assertEqual(sink['Other'].getMetric('REVENUE', '2024FY').value, 5921)
        self.assertIsNone(sink['Other'].getMetric('REVENUE', '2025FY'))

    def test_quarterly_headers_with_different_width_from_amount_rows(self):
        t = FinancialTable()
        t.tableId = 'table_40'
        t.reportType = '6-K'
        t.currency = 'RMB'
        t.unit = 'thousands'
        # Actual 6-K layout: dates/currency cells are at 1,4,7,10, while the
        # wider amount rows put the four numbers at 2,6,10,14 (last is USD).
        t.rows.extend([
            _row('', ['', 'June 30, 2025', '', '', 'March 31, 2026', '', '', 'June 30, 2026', '', '', 'June 30, 2026', '']),
            _row('', ['', 'RMB', '', '', 'RMB', '', '', 'RMB', '', '', 'US$', '']),
            _row('Revenues:', ['']),
            _row('Vehicle sales', ['', '', '28,885,133', '', '', '', '21,533,182', '', '', '', '24,066,488', '', '', '', '3,546,961', '']),
            _row('Other sales and services', ['', '', '1,360,480', '', '', '', '1,449,729', '', '', '', '1,600,402', '', '', '', '235,870', '']),
            _row('Total revenues', ['', '', '30,245,613', '', '', '', '22,982,911', '', '', '', '25,666,890', '', '', '', '3,782,831', '']),
            _row('Cost of sales:', ['']),
            _row('Vehicle sales', ['', '', '(23,273,292)', '', '', '', '(20,225,885)', '', '', '', '(21,795,419)', '', '', '', '(3,212,247)', '']),
            _row('Other sales and services', ['', '', '(905,352)', '', '', '', '(948,981)', '', '', '', '(1,035,416)', '', '', '', '(152,601)', '']),
            _row('Total cost of sales', ['', '', '(24,178,644)', '', '', '', '(21,174,866)', '', '', '', '(22,830,835)', '', '', '', '(3,364,848)', '']),
        ])
        sink = {}
        hits = MetricBlocksHtmlHandler(HtmlExtractionSupport(MetricMapper())).apply(t, _cfg(), sink)
        self.assertGreater(hits, 0)
        for segment, revenue, cost in [
            ('Vehicle', [28885, 21533, 24066], [-23273, -20225, -21795]),
            ('Other', [1360, 1449, 1600], [-905, -948, -1035]),
        ]:
            for period, rev, cogs in zip(['2025Q2', '2026Q1', '2026Q2'], revenue, cost):
                self.assertEqual(sink[segment].getMetric('REVENUE', period).value, rev)
                self.assertEqual(sink[segment].getMetric('COST_OF_REVENUE', period).value, cogs)
                self.assertEqual(sink[segment].getMetric('REVENUE', period).currency, 'RMB')
            self.assertIsNone(sink[segment].getMetric('REVENUE', '2025Q1'))
            self.assertEqual([m.period for m in sink[segment].getMetrics()].count('2026Q2'), 2)

if __name__ == '__main__':
    unittest.main()
