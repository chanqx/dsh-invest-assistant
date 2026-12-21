# -*- coding: utf-8 -*-
"""Regression tests for half-year matrix periods and report-specific PDF mappings."""
import os
import sys
import unittest
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '..', 'scripts', 'segments'))

from engine.config_loader import CompanyConfigLoader  # noqa: E402
from engine.filing_context import FilingContext  # noqa: E402
from engine.model import CompanyConfig, SegmentConfig  # noqa: E402
from engine.pdf_handlers.subsegment_matrix import SubsegmentMatrixHandler  # noqa: E402
from engine.pdf_parser import PdfFileSegmentParser  # noqa: E402
from engine.pdf_support import PdfExtractionSupport  # noqa: E402


def _matrix_config():
    mapping = {
        'layout': 'SUBSEGMENT_MATRIX',
        'columnCount': 4,
        'segmentCodes': ['ep', 'ep', 'trading', 'trading'],
        'periodCodesByColumn': ['CURRENT_H', 'PRIOR_H', 'CURRENT_H', 'PRIOR_H'],
        'filingPeriods': ['Q2'],
        'rowDescriptors': [
            {'metricCode': 'REVENUE'},
            {'metricCode': 'SEGMENT_ASSETS',
             'periodCodesByColumn': ['CURRENT_H', 'PRIOR_FY', 'CURRENT_H', 'PRIOR_FY']},
            {'metricCode': 'CAPEX'},
        ],
    }
    return CompanyConfigLoader._pdf_mapping_from_dict(mapping)


class SubsegmentPeriodsTest(unittest.TestCase):
    def test_loader_keeps_row_period_overrides(self):
        mapping = _matrix_config()
        self.assertEqual(mapping.rowDescriptors[1].periodCodesByColumn,
                         ['CURRENT_H', 'PRIOR_FY', 'CURRENT_H', 'PRIOR_FY'])

    def test_income_periods_and_balance_sheet_overrides_are_independent(self):
        cfg = CompanyConfig(companyCode='600938', segments=[
            SegmentConfig(segmentCode='ep', segmentName='勘探及生产', level=1),
            SegmentConfig(segmentCode='trading', segmentName='贸易业务', level=1),
        ])
        context = FilingContext(2026, 'Q2', 'INTERIM')
        self.assertEqual(context.resolvePeriod('PRIOR_FY'), '2025FY')
        rows = [
            ['收入合计', '100', '90', '40', '35'],
            ['分部资产', '800', '700', '60', '55'],
            ['资本性支出', '30', '25', '8', '7'],
        ]
        sink = {}
        hits = SubsegmentMatrixHandler(PdfExtractionSupport(cfg)).apply(
            _matrix_config(), rows, 't0', 'RMB', 'million', context, sink)
        self.assertEqual(hits, 12)
        self.assertEqual(sink['ep'].getMetric('REVENUE', '2026H1').value, 100.0)
        self.assertEqual(sink['ep'].getMetric('REVENUE', '2025H1').value, 90.0)
        self.assertEqual(sink['ep'].getMetric('SEGMENT_ASSETS', '2026H1').value, 800.0)
        self.assertIsNone(sink['ep'].getMetric('SEGMENT_ASSETS', '2025H1'))
        self.assertEqual(sink['ep'].getMetric('SEGMENT_ASSETS', '2025FY').value, 700.0)
        self.assertEqual(sink['trading'].getMetric('CAPEX', '2025H1').value, 7.0)
        self.assertIsNone(sink['trading'].getMetric('CAPEX', '2025FY'))

    def test_unicode_minus_is_a_placeholder_without_output(self):
        cfg = CompanyConfig(companyCode='600938')
        handler = SubsegmentMatrixHandler(PdfExtractionSupport(cfg))
        for mark in ('−', '－', '﹣'):
            self.assertTrue(PdfExtractionSupport(cfg).isPlaceholderCell(mark))
        rows = [
            ['收入合计', '100', '90', '40', '35'],
            ['分部资产', '800', '700', mark, '55'],
            ['资本性支出', '30', '25', '8', '7'],
        ]
        sink = {}
        hits = handler.apply(_matrix_config(), rows, 't0', 'RMB', 'million',
                             FilingContext(2026, 'Q2', 'INTERIM'), sink)
        self.assertEqual(hits, 11)
        self.assertIsNone(sink['trading'].getMetric('SEGMENT_ASSETS', '2026H1'))

    def test_unmapped_filing_type_is_skipped_before_opening_file(self):
        cfg = CompanyConfig(companyCode='600938', pdfColumnMappings=[_matrix_config()])
        parser = PdfFileSegmentParser()
        parser.setCompanyConfig(cfg)
        self.assertEqual(parser.parse(Path('600938_2026-10-30_QUARTERLY.pdf')), [])


if __name__ == '__main__':
    unittest.main()
