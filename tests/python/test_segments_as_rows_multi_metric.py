# -*- coding: utf-8 -*-
"""Regression tests for SEGMENTS_AS_ROWS PDF mappings (multi-metric or label-checked)."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '..', 'scripts', 'segments'))

from engine.config_loader import CompanyConfigLoader  # noqa: E402
from engine.model import CompanyConfig, Layout, SegmentConfig  # noqa: E402
from engine.pdf_handlers.segments_as_rows import SegmentsAsRowsHandler  # noqa: E402
from engine.pdf_support import PdfExtractionSupport  # noqa: E402


class _Context:
    def resolvePeriod(self, code):
        return {'CURRENT_P': '2025FY', 'PRIOR_P': '2024FY', 'CURRENT_H': '2026H1', 'CURRENT_Q': '2026Q3'}.get(code)


MAPPING = {
    'layout': 'SEGMENTS_AS_ROWS',
    'columnCount': 6,
    'segmentCodes': ['container_shipping', 'terminal_ports'],
    'periodCodesByColumn': ['CURRENT_P', 'CURRENT_P', '', '', '', ''],
    'metricCodesByColumn': ['REVENUE', 'COST_OF_REVENUE', '', '', '', ''],
    'filingPeriods': ['FY'],
}
ROWS = [
    ['集装箱航运业务', '210,731,494,147.06', '169,767,735,549.79', '19.44', '-6.74', '6.16', 'x'],
    ['码头业务', '12,041,307,540.80', '8,921,117,703.55', '25.91', '11.39', '15.72', 'x'],
    ['小计', '222,772,801,687.86', '178,688,853,253.34', '19.79', '-5.92', '6.60', 'x'],
    ['合计', '219,503,805,222.70', '175,494,573,412.88', '20.05', '-6.14', '6.51', 'x'],
]


def _config():
    return CompanyConfig(companyCode='601919', segments=[
        SegmentConfig(segmentCode='container_shipping', segmentName='集装箱航运业务', level=1),
        SegmentConfig(segmentCode='terminal_ports', segmentName='码头业务', level=1, aliases=['码头分部']),
    ])


class MultiMetricRowsTest(unittest.TestCase):
    def test_loader_keeps_metric_columns(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / '601919.json'
            p.write_text(json.dumps({'companyCode': '601919', 'segments': [{'segmentCode': 's'}], 'pdfColumnMappings': [MAPPING]}), encoding='utf-8')
            cfg = CompanyConfigLoader(Path(d)).loadFromFile(p)
        self.assertEqual(len(cfg.pdfColumnMappings), 1)
        m = cfg.pdfColumnMappings[0]
        self.assertEqual(m.layout, Layout.SEGMENTS_AS_ROWS)
        self.assertEqual(m.metricCodesByColumn, MAPPING['metricCodesByColumn'])
        self.assertEqual(m.periodCodesByColumn, MAPPING['periodCodesByColumn'])

    def test_reads_revenue_and_cost_columns_in_millions(self):
        cfg = _config()
        support = PdfExtractionSupport(cfg)
        mapping = CompanyConfigLoader._pdf_mapping_from_dict(MAPPING)
        sink = {}
        hits = SegmentsAsRowsHandler(support).apply(mapping, ROWS, 't0', 'RMB', 'yuan', _Context(), sink)
        self.assertEqual(hits, 4)
        container = sink['container_shipping']
        ports = sink['terminal_ports']
        self.assertAlmostEqual(container.getMetric('REVENUE', '2025FY').value, 210731.49414706, places=4)
        self.assertAlmostEqual(container.getMetric('COST_OF_REVENUE', '2025FY').value, 169767.73554979, places=4)
        self.assertAlmostEqual(ports.getMetric('REVENUE', '2025FY').value, 12041.3075408, places=4)
        self.assertAlmostEqual(ports.getMetric('COST_OF_REVENUE', '2025FY').value, 8921.11770355, places=4)
        self.assertNotIn('小计', sink)
        self.assertNotIn('合计', sink)
        self.assertEqual(sink['container_shipping'].getMetric('REVENUE', '2025FY').metricCode, 'REVENUE')
        self.assertEqual(sink['container_shipping'].getMetric('COST_OF_REVENUE', '2025FY').metricCode, 'COST_OF_REVENUE')

    def test_single_metric_mapping_still_works(self):
        cfg = CompanyConfig(companyCode='00700')
        support = PdfExtractionSupport(cfg)
        mapping = CompanyConfigLoader._pdf_mapping_from_dict({
            'layout': 'SEGMENTS_AS_ROWS', 'columnCount': 1, 'segmentCodes': ['VAS', 'ONLINE_ADS', 'TOTAL'],
            'periodCodesByColumn': ['CURRENT_Q'], 'metricCode': 'REVENUE',
        })
        sink = {}
        hits = SegmentsAsRowsHandler(support).apply(mapping, [['VAS', '98,326'], ['ONLINE_ADS', '43,049'], ['TOTAL', '141,375']], 't0', 'RMB', 'million', _Context(), sink)
        self.assertEqual(hits, 2)
        self.assertEqual(sink['VAS'].getMetric('REVENUE', '2026Q3').value, 98326.0)
        self.assertEqual(sink['ONLINE_ADS'].getMetric('REVENUE', '2026Q3').value, 43049.0)

    def test_misaligned_metric_columns_are_rejected(self):
        cfg = _config()
        support = PdfExtractionSupport(cfg)
        mapping = CompanyConfigLoader._pdf_mapping_from_dict(dict(MAPPING, metricCodesByColumn=['REVENUE']))
        sink = {}
        self.assertEqual(SegmentsAsRowsHandler(support).apply(mapping, ROWS, 't0', 'RMB', 'yuan', _Context(), sink), 0)
        self.assertEqual(sink, {})

    def test_blank_period_column_does_not_validate_or_output(self):
        cfg = _config()
        support = PdfExtractionSupport(cfg)
        mapping = CompanyConfigLoader._pdf_mapping_from_dict(dict(MAPPING, periodCodesByColumn=['CURRENT_P', '', '', '', '', '']))
        rows = [r[:] for r in ROWS]
        rows[0][2] = 'not-a-number'
        sink = {}
        hits = SegmentsAsRowsHandler(support).apply(mapping, rows, 't0', 'RMB', 'yuan', _Context(), sink)
        self.assertEqual(hits, 2)
        self.assertEqual(set(m.metricCode for m in sink['container_shipping'].metrics), {'REVENUE'})

    def test_unrelated_rows_before_segments_are_not_selected_by_position(self):
        cfg = _config()
        support = PdfExtractionSupport(cfg)
        mapping = CompanyConfigLoader._pdf_mapping_from_dict(MAPPING)
        unrelated = [['一、营业收入', '391,058,496,607.18', '333,693,943,224.16', 'x', 'x', 'x', 'x'],
                     ['其中：主营业务收入', '200,382,772,670.87', '133,693,829,778.47', 'x', 'x', 'x', 'x']]
        sink = {}
        hits = SegmentsAsRowsHandler(support).apply(mapping, unrelated + ROWS, 't0', 'RMB', 'yuan', _Context(), sink)
        self.assertEqual(hits, 4)
        self.assertAlmostEqual(sink['container_shipping'].getMetric('REVENUE', '2025FY').value, 210731.49414706, places=4)
        self.assertAlmostEqual(sink['terminal_ports'].getMetric('COST_OF_REVENUE', '2025FY').value, 8921.11770355, places=4)

    def test_unrelated_numeric_table_is_rejected_entirely(self):
        cfg = _config()
        support = PdfExtractionSupport(cfg)
        mapping = CompanyConfigLoader._pdf_mapping_from_dict(MAPPING)
        rows = [['一、营业收入', '391,058,496,607.18', '333,693,943,224.16', 'x', 'x', 'x', 'x'],
                ['二、营业总成本', '355,000,000,000.00', '300,000,000,000.00', 'x', 'x', 'x', 'x']]
        sink = {}
        self.assertEqual(SegmentsAsRowsHandler(support).apply(mapping, rows, 't0', 'RMB', 'yuan', _Context(), sink), 0)
        self.assertEqual(sink, {})

    def test_segment_name_tolerates_wrapped_whitespace_and_aliases(self):
        cfg = _config()
        support = PdfExtractionSupport(cfg)
        mapping = CompanyConfigLoader._pdf_mapping_from_dict(MAPPING)
        rows = [r[:] for r in ROWS]
        rows[0][0] = '集 装 箱航运\n业务'
        rows[1][0] = '码头分部'
        sink = {}
        self.assertEqual(SegmentsAsRowsHandler(support).apply(mapping, rows, 't0', 'RMB', 'yuan', _Context(), sink), 4)
        self.assertIn('container_shipping', sink)
        self.assertIn('terminal_ports', sink)


if __name__ == '__main__':
    unittest.main()

