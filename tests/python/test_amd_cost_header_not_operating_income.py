# -*- coding: utf-8 -*-
"""回归测试：分部表里「Cost of sales and operating expenses:」是成本段，不是经营利润段。

AMD 2025Q2 10-Q 的分部表（Note 4）按区块顺序给出
Net revenue: / Cost of sales and operating expenses: / Operating income (loss):
三个区块。旧逻辑用宽泛关键词（operating/income/profit）找经营利润区块头，先命中
「Cost of sales and operating expenses:」，把它下面的成本行（Data Center 3,395）
错标成 OPERATING_INCOME，算出 104.8% 的荒谬营业利润率。真实值应为 (155)（亏损）。

运行：python -m unittest discover -s tests/python -p 'test_amd_cost_header_not_operating_income.py' -v
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '..', 'scripts', 'segments'))

from engine.config_loader import CompanyConfigLoader  # noqa: E402
from engine.data_extractor import DataExtractor  # noqa: E402
from engine.metric_mapper import MetricMapper  # noqa: E402
from engine.model import FinancialTable, TableCell, TableRow  # noqa: E402
from engine.segment_recognizer import SegmentRecognizer  # noqa: E402


def _row(label, *values):
    row = TableRow()
    row.label = label
    for value in values:
        row.addCell(TableCell(value))
    return row


def _amd_table():
    table = FinancialTable()
    table.tableId = 't0'
    table.title = 'Segment Reporting'
    table.period = 'Three Months Ended June 28, 2025'
    table.reportType = '10-Q'
    table.rows.extend([
        _row('', '', 'June 28, 2025', 'June 29, 2024'),
        _row('Net revenue:'),
        _row('Data Center', '$ 3,240', '$ 2,834'),
        _row('Client and Gaming'),
        _row('Client', '2,499', '1,492'),
        _row('Gaming', '1,122', '648'),
        _row('Total Client and Gaming', '3,621', '2,140'),
        _row('Embedded', '824', '861'),
        _row('Total net revenue', '7,685', '5,835'),
        _row('Cost of sales and operating expenses:'),
        _row('Data Center', '3,395', '2,091'),
        _row('Client and Gaming', '2,854', '1,974'),
        _row('Embedded', '549', '516'),
        _row('All other', '1,021', '985'),
        _row('Total cost of sales and operating expenses', '7,819', '5,566'),
        _row('Operating income (loss):'),
        _row('Data Center', '( 155 )', '743'),
        _row('Client and Gaming', '767', '166'),
        _row('Embedded', '275', '345'),
        _row('All other', '( 1,021 )', '( 985 )'),
        _row('Total operating income (loss)', '( 134 )', '269'),
    ])
    return table


class AmdCostHeaderTest(unittest.TestCase):
    def setUp(self):
        config = CompanyConfigLoader().loadConfig('AMD')
        self.extractor = DataExtractor(SegmentRecognizer(config), MetricMapper())

    def _segments(self):
        return {s.segmentCode: s for s in self.extractor.extractSegmentData(_amd_table())}

    def test_cost_header_is_not_read_as_operating_income(self):
        segments = self._segments()
        dc = segments['data_center']
        # 2025Q2 真实经营利润是 -155，不是成本行的 3,395。
        self.assertEqual(dc.getMetric('OPERATING_INCOME', '2025Q2').value, -155.0)
        self.assertEqual(dc.getMetric('OPERATING_INCOME', '2024Q2').value, 743.0)
        # 收入不受影响，利润率不再 >100%。
        self.assertEqual(dc.getMetric('REVENUE', '2025Q2').value, 3240.0)

    def test_all_segments_use_the_income_block(self):
        segments = self._segments()
        self.assertEqual(segments['client_and_gaming'].getMetric('OPERATING_INCOME', '2025Q2').value, 767.0)
        self.assertEqual(segments['embedded'].getMetric('OPERATING_INCOME', '2025Q2').value, 275.0)


if __name__ == '__main__':
    unittest.main()


def _annual_table():
    """AMD 10-K annual table: 'Year Ended' + bare date headers (no quarter phrase)."""
    table = FinancialTable()
    table.tableId = 'annual'
    table.title = 'Untitled Table'
    table.rows.extend([
        _row('', 'Year Ended', '', ''),
        _row('', 'December 27, 2025', '', 'December 28, 2024'),
        _row('', '(In millions)'),
        _row('Net revenue:'),
        _row('Data Center', '$ 16,635', '', '$ 12,579'),
        _row('Total net revenue', '34,639', '', '25,785'),
        _row('Cost of sales and operating expenses:'),
        _row('Data Center', '13,032', '', '9,097'),
        _row('Operating income (loss):'),
        _row('Data Center', '3,603', '', '3,482'),
    ])
    return table


class AmdAnnualPeriodTest(unittest.TestCase):
    def setUp(self):
        config = CompanyConfigLoader().loadConfig('AMD')
        self.extractor = DataExtractor(SegmentRecognizer(config), MetricMapper())

    def test_annual_table_stays_FY_not_Q4(self):
        segs = {s.segmentCode: s for s in self.extractor.extractSegmentData(_annual_table())}
        dc = segs['data_center']
        # 10-K 的 Year Ended 列是全年数，不能被列头的日期（December -> Q4）改成 2025Q4。
        self.assertEqual(dc.getMetric('OPERATING_INCOME', '2025FY').value, 3603.0)
        self.assertEqual(dc.getMetric('REVENUE', '2025FY').value, 16635.0)
        self.assertIsNone(dc.getMetric('OPERATING_INCOME', '2025Q4'))

    def test_quarter_table_dates_still_map_to_quarter(self):
        # defaultQuarter 是 Q2 时，裸日期列头仍按月份归季（不能把季度表全改成 FY）。
        segs = {s.segmentCode: s for s in self.extractor.extractSegmentData(_amd_table())}
        self.assertEqual(segs['data_center'].getMetric('REVENUE', '2025Q2').value, 3240.0)
