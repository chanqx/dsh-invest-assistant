# -*- coding: utf-8 -*-
"""回归测试：scripts/fetch_kline_json.py 的分页拉取与 bar 归一化。

只用标准库 unittest，不需要 futu SDK / OpenD：这里用假 ctx 驱动分页循环。
运行：python -m unittest discover -s tests/python -v
"""
import math
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '..', 'scripts'))

import fetch_kline_json as fk  # noqa: E402


class FakeKLType:
    K_DAY = 'K_DAY'
    K_WEEK = 'K_WEEK'


class FakeAuType:
    QFQ = 'QFQ'
    NONE = 'NONE'


class FakeSession:
    NONE = 'NONE'


class FakeFutu:
    KLType = FakeKLType
    AuType = FakeAuType
    Session = FakeSession


class FakeFrame:
    def __init__(self, rows):
        self.rows = rows

    def to_dict(self, orient):
        assert orient == 'records'
        return self.rows


class FakeCtx:
    """Returns queued (ret, rows, next_key) tuples, one per request."""

    def __init__(self, pages):
        self.pages = list(pages)
        self.calls = []

    def request_history_kline(self, code, **kwargs):
        self.calls.append({'code': code, **kwargs})
        ret, rows, key = self.pages.pop(0)
        return ret, FakeFrame(rows), key


def bar_row(time_key='2025-01-02 00:00:00', close=100.0):
    return {
        'time_key': time_key,
        'open': 99.0,
        'high': 101.0,
        'low': 98.0,
        'close': close,
        'volume': 1000,
        'turnover': 99999.0,
        'change_rate': 1.23456,
        'last_close': 98.5,
    }


class NumberTest(unittest.TestCase):
    def test_nan_and_inf_become_none(self):
        self.assertIsNone(fk._num(float('nan')))
        self.assertIsNone(fk._num(math.inf))
        self.assertIsNone(fk._num('not-a-number'))
        self.assertIsNone(fk._num(None))

    def test_rounding(self):
        self.assertEqual(fk._num('1.23456789'), 1.234568)
        self.assertEqual(fk._num(100), 100.0)


class BarTest(unittest.TestCase):
    def test_record_maps_to_camel_case_bar(self):
        bar = fk._bar(bar_row())
        self.assertEqual(bar['timeKey'], '2025-01-02 00:00:00')
        self.assertEqual(bar['date'], '2025-01-02')
        self.assertEqual(bar['close'], 100.0)
        self.assertEqual(bar['changeRate'], 1.2346)

    def test_row_without_close_is_dropped(self):
        row = bar_row()
        row['close'] = None
        self.assertIsNone(fk._bar(row))

    def test_row_without_time_key_is_dropped(self):
        self.assertIsNone(fk._bar(bar_row(time_key='')))


class WindowTest(unittest.TestCase):
    def test_valid_window_parses_dates(self):
        first, last = fk.validate_window('2024-01-02', '2024-12-31')
        self.assertEqual(first.isoformat(), '2024-01-02')
        self.assertEqual(last.isoformat(), '2024-12-31')

    def test_reversed_window_is_rejected(self):
        with self.assertRaises(ValueError):
            fk.validate_window('2025-01-05', '2025-01-02')

    def test_bad_format_is_rejected(self):
        with self.assertRaises(ValueError):
            fk.validate_window('2025/01/02', '2025-01-03')


class FetchBarsTest(unittest.TestCase):
    def test_pages_until_page_key_is_empty(self):
        ctx = FakeCtx([
            (0, [bar_row(), bar_row('2025-01-03 00:00:00', 101.0)], b'next'),
            (0, [bar_row('2025-01-06 00:00:00', 102.0)], b''),
        ])
        bars, errors, pages = fk.fetch_bars(
            ctx, FakeFutu, 'US.AAPL', '2025-01-02', '2025-01-06', 'K_DAY', 'QFQ', 1000, 0, 10
        )
        self.assertEqual(len(bars), 3)
        self.assertEqual(pages, 2)
        self.assertEqual(errors, [])
        self.assertEqual([c['page_req_key'] for c in ctx.calls], [None, b'next'])
        self.assertEqual(ctx.calls[0]['max_count'], 1000)
        self.assertEqual(ctx.calls[0]['ktype'], FakeKLType.K_DAY)
        self.assertEqual(ctx.calls[0]['session'], FakeSession.NONE)

    def test_ret_error_raises(self):
        ctx = FakeCtx([(1, 'boom', None)])
        with self.assertRaises(RuntimeError):
            fk.fetch_bars(ctx, FakeFutu, 'US.AAPL', '2025-01-02', '2025-01-06', 'K_DAY', 'QFQ', 1000, 0, 10)

    def test_empty_page_records_a_warning(self):
        ctx = FakeCtx([(0, [], b'')])
        bars, errors, pages = fk.fetch_bars(
            ctx, FakeFutu, 'US.AAPL', '2025-01-02', '2025-01-06', 'K_DAY', 'QFQ', 1000, 0, 10
        )
        self.assertEqual(bars, [])
        self.assertEqual(pages, 1)
        self.assertTrue(errors)

    def test_page_cap_stops_the_loop(self):
        ctx = FakeCtx([(0, [bar_row()], b'k1'), (0, [bar_row()], b'k2')])
        bars, errors, pages = fk.fetch_bars(
            ctx, FakeFutu, 'US.AAPL', '2025-01-02', '2025-01-06', 'K_DAY', 'QFQ', 1000, 0, 2
        )
        self.assertEqual(len(bars), 2)
        self.assertEqual(pages, 2)
        self.assertTrue(any('maxPages' in e for e in errors))


if __name__ == '__main__':
    unittest.main()
