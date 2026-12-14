# -*- coding: utf-8 -*-
"""回归测试：scripts/segments/extract_pdf_tables.py 的行切分与文本表聚合。

只用标准库 unittest，不需要 pytest。
运行：python -m unittest discover -s tests/python -v

重点覆盖 2026-11 那次「00700 分部毛利缺失」的根因：
毛利表里「其他」行的同比是 `NM` 而不是数字，tokenizer 若把它当 label 的分界，
该行会少 1 列，令整张表列数不齐，被 SegmentsAsRowsHandler 整体丢弃（静默无 warning）。
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '..', 'scripts', 'segments'))

import extract_pdf_tables as ept  # noqa: E402


class TokenizeLineTest(unittest.TestCase):
    def test_plain_numeric_row_keeps_all_columns(self):
        self.assertEqual(
            ept._tokenize_line_for_table('增值服務 58,623 47,513 23% 61%'),
            ['增值服務', '58,623', '47,513', '23%', '61%'],
        )

    def test_nm_column_becomes_empty_placeholder(self):
        """`NM` 占一列但不可解析，必须留空串，否则该行少一列。"""
        self.assertEqual(
            ept._tokenize_line_for_table('其他 414 44 NM 16% 3%'),
            ['其他', '414', '44', '', '16%', '3%'],
        )

    def test_na_variants_are_placeholders_too(self):
        for token in ('N/A', 'N/M', 'NA', '不適用'):
            with self.subTest(token=token):
                self.assertEqual(
                    ept._tokenize_line_for_table('其他 414 44 %s 16%% 3%%' % token),
                    ['其他', '414', '44', '', '16%', '3%'],
                )

    def test_dash_placeholder_matches_nm_width(self):
        """破折号与 NM 必须产出同样宽度，两条路径不能漂移。"""
        dash = ept._tokenize_line_for_table('其他 414 44 - 16% 3%')
        nm = ept._tokenize_line_for_table('其他 414 44 NM 16% 3%')
        self.assertEqual(dash, nm)

    def test_repeated_nm_columns_are_all_kept(self):
        self.assertEqual(
            ept._tokenize_line_for_table('其他 414 NM NM 16% 3%'),
            ['其他', '414', '', '', '16%', '3%'],
        )

    def test_negative_percent_is_numeric_not_placeholder(self):
        self.assertEqual(
            ept._tokenize_line_for_table('其他 253 296 -15% 14% 15%'),
            ['其他', '253', '296', '-15%', '14%', '15%'],
        )

    def test_label_only_nm_line_is_rejected(self):
        """整行没有真标签（NM 被当成 label）时必须返回 None，不能造出假表行。"""
        self.assertIsNone(ept._tokenize_line_for_table('NM 414 44 16% 3%'))

    def test_line_without_numbers_is_rejected(self):
        self.assertIsNone(ept._tokenize_line_for_table('分部資料'))
        self.assertIsNone(ept._tokenize_line_for_table(''))

    def test_single_number_is_rejected(self):
        """至少 2 个真数字才算数据行，否则页眉/页码会被误收。"""
        self.assertIsNone(ept._tokenize_line_for_table('截至十二月三十一日 2025'))


class PlaintextRowsTest(unittest.TestCase):
    """一组行整体聚合时，列数按多数派对齐，NM 行不得破坏整表列宽。"""

    PAGE = '\n'.join([
        '增值服務 58,623 47,513 23% 61% 57%',
        '網絡廣告 20,551 15,894 29% 57% 53%',
        '金融科技及企業服務 29,210 25,377 15% 50% 48%',
        '其他 414 44 NM 16% 3%',
        '收入總額 108,798 88,828 22% 56% 53%',
    ])

    def test_gross_profit_table_keeps_every_row_aligned(self):
        tables = ept._extract_plaintext_rows(self.PAGE)
        self.assertEqual(len(tables), 1)
        widths = {len(row) for row in tables[0]}
        self.assertEqual(widths, {6}, '每行都必须是 1 个标签 + 5 列，NM 行不能少列')
        self.assertEqual(len(tables[0]), 5)

    def test_nm_row_survives_with_empty_cell(self):
        rows = ept._extract_plaintext_rows(self.PAGE)[0]
        others = [row for row in rows if row[0] == '其他']
        self.assertEqual(len(others), 1)
        self.assertEqual(others[0], ['其他', '414', '44', '', '16%', '3%'])

    def test_two_line_label_is_merged(self):
        page = '\n'.join([
            '金融科技及',
            '企業服務 60,818 56,125 8% 31% 33%',
            '網絡廣告 20,551 15,894 29% 57% 53%',
            '增值服務 58,623 47,513 23% 61% 57%',
        ])
        tables = ept._extract_plaintext_rows(page)
        self.assertEqual(len(tables), 1)
        labels = [row[0] for row in tables[0]]
        self.assertIn('金融科技及 企業服務', labels)


class RepairGlitchedNumbersTest(unittest.TestCase):
    def test_split_thousands_group_is_rejoined(self):
        self.assertEqual(
            ept._repair_glitched_numbers('(31,911,64 2)'),
            '(31,911,642)',
        )

    def test_space_before_closing_paren_is_removed(self):
        self.assertEqual(
            ept._repair_glitched_numbers('(74,880,316 )'),
            '(74,880,316)',
        )

    def test_space_after_opening_paren_is_removed(self):
        # 右对齐负数：pdfplumber 会在 "(" 后插入空格，导致该行数字 token 切不出来
        self.assertEqual(
            ept._repair_glitched_numbers('有道 (561,420) (741,720) (710,356) ( 98,383)'),
            '有道 (561,420) (741,720) (710,356) (98,383)',
        )

    def test_normal_line_is_untouched(self):
        line = '增值服務 58,623 47,513'
        self.assertEqual(ept._repair_glitched_numbers(line), line)


class ParseNumberTest(unittest.TestCase):
    def test_parenthesised_value_is_negative(self):
        self.assertEqual(ept.parse_number('(1,234)'), -1234.0)

    def test_percent_and_comma_are_stripped(self):
        self.assertEqual(ept.parse_number('23%'), 23.0)

    def test_empty_placeholder_parses_to_none(self):
        self.assertIsNone(ept.parse_number(''))
        self.assertIsNone(ept.parse_number('NM'))


if __name__ == '__main__':
    unittest.main()
