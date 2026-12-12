# -*- coding: utf-8 -*-
"""回归测试：scripts/fetch_option_chain_json.py 的合约/报价归一化。

只用标准库 unittest，不需要 futu SDK / OpenD：用假 ctx 与假 DataFrame 驱动。
运行：python -m unittest discover -s tests/python -v

覆盖的两个真实缺陷（端到端冒烟时发现）：
1. `get_option_quote` 接收的是 OptionStrategyLeg 列表而不是合约代码列表，且只
   返回一条聚合行 —— 所以报价必须走 `get_market_snapshot`。
2. `OptionDataFilter.delta_min = 0.05` 会丢掉所有 PUT（PUT delta 为负），
   只留下 CALL 阶梯，导致跨式/宽跨式/铁鹰/蝶式无候选。
"""
import argparse
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '..', 'scripts'))

import fetch_option_chain_json as fo  # noqa: E402


class FakeRow(dict):
    """dict 行，模拟 pandas Series 的 .get 语义。"""


class FakeFrame:
    def __init__(self, rows):
        self.rows = rows
        self.columns = list(rows[0].keys()) if rows else []

    def to_dict(self, orient='records'):
        assert orient == 'records'
        return list(self.rows)

    def __len__(self):
        return len(self.rows)

    def __iter__(self):
        return iter(self.rows)


class FakeFilter:
    def __init__(self):
        self.delta_min = None
        self.delta_max = None
        self.vol_min = None
        self.open_interest_min = None


class FakeFutu:
    OptionDataFilter = FakeFilter

    class OptionType:
        ALL = 'ALL'
        CALL = 'CALL'
        PUT = 'PUT'


class RecordingCtx:
    """记录 get_option_chain / get_market_snapshot 的调用参数。"""

    def __init__(self, chain_rows, snapshot_rows):
        self.chain_rows = chain_rows
        self.snapshot_rows = snapshot_rows
        self.chain_kwargs = None
        self.snapshot_calls = []
        self.quote_calls = []

    def get_option_chain(self, code, **kwargs):
        self.chain_kwargs = kwargs
        return 0, FakeFrame(self.chain_rows)

    def get_market_snapshot(self, codes):
        self.snapshot_calls.append(list(codes))
        wanted = set(codes)
        return 0, FakeFrame([row for row in self.snapshot_rows if row.get('code') in wanted])

    def get_option_quote(self, legs):
        # 真 SDK 在这里要求 OptionStrategyLeg 对象；如果实现回退到它就会炸。
        self.quote_calls.append(legs)
        raise AssertionError('fetch_quotes must not call get_option_quote')


def args_for(**overrides):
    base = dict(
        option_type='ALL',
        delta_min=0.05,
        delta_max=0.95,
        min_volume=0,
        min_open_interest=0,
        expiry_policy='nearest_after',
        max_contracts=40,
        max_strikes_per_side=12,
    )
    base.update(overrides)
    return argparse.Namespace(**base)


def chain_rows():
    rows = []
    for strike in (95, 100, 105):
        for kind in ('CALL', 'PUT'):
            rows.append({
                'code': 'US.TEST%s%d' % (kind[0], strike),
                'name': 'TEST %d %s' % (strike, kind),
                'option_type': kind,
                'strike_price': float(strike),
                'strike_time': '2027-01-15',
                'lot_size': 100,
                'expiration_cycle': 'MONTH',
                'suspension': False,
                'stock_owner': 'US.TEST',
            })
    return rows


def snapshot_rows():
    rows = []
    for strike in (95, 100, 105):
        for kind in ('CALL', 'PUT'):
            rows.append({
                'code': 'US.TEST%s%d' % (kind[0], strike),
                'last_price': 5.0,
                'prev_close_price': 4.8,
                'bid_price': 4.9,
                'ask_price': 5.1,
                'volume': 120.0,
                'option_open_interest': 3400,
                'option_implied_volatility': 28.5,
                'option_delta': 0.52 if kind == 'CALL' else -0.48,
                'option_gamma': 0.02,
                'option_vega': 0.11,
                'option_theta': -0.03,
                'option_rho': 0.08,
                'option_strike_price': float(strike),
                'option_expiry_date_distance': 34,
                'option_type': kind,
                'strike_time': '2027-01-15',
                'suspicion': None,
                'suspension': False,
                'update_time': '2026-12-11 15:40:56',
            })
    return rows


class DeltaBandTests(unittest.TestCase):
    """PUT delta 为负，ALL 请求必须把区间镜像成 [-max, +max]。"""

    def _band(self, option_type):
        ctx = RecordingCtx(chain_rows(), snapshot_rows())
        fo.fetch_chain(ctx, FakeFutu, 'US.TEST', '2027-01-15', args_for(option_type=option_type))
        filt = ctx.chain_kwargs['data_filter']
        return filt.delta_min, filt.delta_max

    def test_all_keeps_puts_by_mirroring_the_band(self):
        low, high = self._band('ALL')
        self.assertLess(low, 0, 'ALL must admit negative (put) deltas')
        self.assertEqual(high, 0.95)

    def test_call_only_keeps_the_plain_band(self):
        low, high = self._band('CALL')
        self.assertEqual((low, high), (0.05, 0.95))

    def test_put_only_mirrors_into_negatives(self):
        low, high = self._band('PUT')
        self.assertEqual((low, high), (-0.95, -0.05))


class QuoteFetchTests(unittest.TestCase):
    """报价必须走 market snapshot，且字段取 option_* 前缀列。"""

    def test_quotes_use_market_snapshot_not_option_quote(self):
        ctx = RecordingCtx(chain_rows(), snapshot_rows())
        contracts = fo.fetch_chain(ctx, FakeFutu, 'US.TEST', '2027-01-15', args_for())
        quotes, errors = fo.fetch_quotes(ctx, FakeFutu, contracts, 0)
        self.assertEqual(errors, [])
        self.assertEqual(ctx.quote_calls, [], 'get_option_quote takes legs, not codes')
        self.assertTrue(ctx.snapshot_calls, 'quotes must come from get_market_snapshot')
        self.assertEqual(len(quotes), len(contracts))
        quote = quotes['US.TESTC100']
        self.assertEqual(quote['impliedVolatility'], 28.5)
        self.assertEqual(quote['openInterest'], 3400)
        self.assertEqual(quote['delta'], 0.52)
        self.assertEqual(quote['daysToExpiry'], 34)
        self.assertEqual(quote['strikePrice'], 100.0)
        self.assertEqual(quote['optionType'], 'CALL')

    def test_chunks_respect_the_batch_size(self):
        ctx = RecordingCtx(chain_rows(), snapshot_rows())
        contracts = fo.fetch_chain(ctx, FakeFutu, 'US.TEST', '2027-01-15', args_for())
        fo.fetch_quotes(ctx, FakeFutu, contracts, 0, chunk_size=2)
        self.assertTrue(all(len(chunk) <= 2 for chunk in ctx.snapshot_calls))


if __name__ == '__main__':
    unittest.main()
