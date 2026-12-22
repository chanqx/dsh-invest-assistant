# -*- coding: utf-8 -*-
"""回归测试：丰田式 HTML 分部表的期间推断与通用兜底开关。

- `_infer_table_period` 应优先取表前的期间短语；表后的期间标题可能属于下一张表
  （丰田 20-F 的 FY2025 分部表后面紧跟 "For the year ended March 31, 2026" 标题）。
- `first half ended ...` 是半年期间短语，应被识别。
- `disableGenericFallback` 打开后，通用兜底 handler 不再把合并利润表 / 地区收入表里的
  "Financial services" 行当成分部数据。

运行：python -m unittest discover -s tests/python -v
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '..', 'scripts', 'segments'))

from bs4 import BeautifulSoup  # noqa: E402
from engine.data_extractor import DataExtractor  # noqa: E402
from engine.html_orchestrator import HtmlReportOrchestrator  # noqa: E402
from engine.html_parser import HtmlReportParser  # noqa: E402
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
from engine.segment_recognizer import SegmentRecognizer  # noqa: E402


def _row(label, texts):
    r = TableRow()
    r.label = label
    for txt in texts:
        r.addCell(TableCell(txt))
    return r


class PeriodInferenceTest(unittest.TestCase):
    def setUp(self):
        self.parser = HtmlReportParser()

    def _periods(self, html):
        soup = BeautifulSoup(html, 'lxml')
        return [self.parser._infer_table_period(t) for t in soup.find_all('table')]

    def test_preceding_phrase_wins_over_next_table_heading(self):
        html = (
            '<p>For the year ended March 31, 2025</p>'
            '<table><tr><td>Automotive</td></tr></table>'
            '<p>For the year ended March 31, 2026</p>'
            '<table><tr><td>Automotive</td></tr></table>'
        )
        periods = self._periods(html)
        self.assertIn('2025', periods[0])
        self.assertNotIn('2026', periods[0])
        self.assertIn('2026', periods[1])

    def test_first_half_phrase_is_recognized(self):
        html = '<p>For the first half ended September 30, 2025:</p><table><tr><td>x</td></tr></table>'
        self.assertEqual(self._periods(html)[0].lower(), 'first half ended september 30 2025')


class GenericFallbackOptOutTest(unittest.TestCase):
    @staticmethod
    def _cfg(disable):
        return CompanyConfig(
            companyCode='TM',
            defaultUnit='million',
            fiscalYearEndMonth=3,
            disableGenericFallback=disable,
            segments=[
                SegmentConfig(
                    segmentCode='financial_services_operations',
                    segmentName='Financial services operations',
                    aliases=['Financial services'],
                )
            ],
            metricMappingRules=[MetricMappingRule(standardMetricCode='REVENUE', rawMetricNames=['Revenues'])],
        )

    @staticmethod
    def _geography_table():
        """A consolidated/geography style table: 'Financial services' is a line item."""
        t = FinancialTable()
        t.tableId = 'g0'
        t.title = 'Sales Revenues and Operating Income by Geography'
        t.rows.append(_row('', ['', 'Yen in millions', '']))
        t.rows.append(_row('', ['', '2025', '', '', '2026', '', '', 'Amount', '', '']))
        t.rows.append(_row('Sales revenues:', ['', '', '', '', '', '', '', '', '', '']))
        t.rows.append(_row('Financial services', ['', '', '390,606', '', '', '', '422,260', '', '', '']))
        t.rows.append(_row('Operating income', ['', '', '3,151,123', '', '', '', '2,321,038', '', '', '']))
        return t

    def _extract(self, cfg):
        support = HtmlExtractionSupport(MetricMapper())
        recognizer = SegmentRecognizer(cfg)
        extractor = DataExtractor(recognizer, MetricMapper())
        orchestrator = HtmlReportOrchestrator.standard(support, recognizer, extractor)
        return orchestrator.extractFromTables([self._geography_table()], cfg)

    def test_generic_fallback_reads_segment_like_line_item_by_default(self):
        segs = self._extract(self._cfg(False))
        self.assertEqual(len(segs), 1)
        self.assertGreater(len(segs[0].metrics), 0)

    def test_disable_generic_fallback_skips_line_item_table(self):
        segs = self._extract(self._cfg(True))
        self.assertEqual(segs, [])


if __name__ == '__main__':
    unittest.main()
