# -*- coding: utf-8 -*-
"""回归测试：分部配置的 matchExact / metricCodes 可选覆盖项。

AMD 的 Client / Gaming 是 Client and Gaming 的子分部：收入只披露在子行
（Client、Gaming），父行 "Client and Gaming" 是空分组头；若用默认子串匹配，
子分部会误命中父分组头。matchExact 让子分部只精确匹配自己的行；
metricCodes 白名单把子分部限制在收入指标，避免把收入值误当成营业利润。

运行：python -m unittest discover -s tests/python -p 'test_segment_config_overrides.py' -v
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '..', 'scripts', 'segments'))

from engine.config_loader import CompanyConfigLoader  # noqa: E402
from engine.metric_mapper import MetricMapper  # noqa: E402
from engine.model import SegmentConfig  # noqa: E402
from engine.segment_recognizer import SegmentRecognizer  # noqa: E402


class SegmentConfigOverridesTest(unittest.TestCase):
    def test_match_exact_only_matches_own_label(self):
        child = SegmentConfig(segmentCode='client', segmentName='Client',
                              aliases=['Client'], matchExact=True)
        self.assertTrue(child.matches('Client'))
        self.assertFalse(child.matches('Client and Gaming'))
        self.assertFalse(child.matches('Total Client and Gaming'))

    def test_default_substring_behavior_unchanged(self):
        parent = SegmentConfig(segmentCode='client_and_gaming',
                               segmentName='Client and Gaming',
                               aliases=['Client and Gaming'])
        self.assertTrue(parent.matches('Total Client and Gaming'))
        # default (matchExact=False) still substring-matches
        loose = SegmentConfig(segmentCode='client', segmentName='Client', aliases=['Client'])
        self.assertTrue(loose.matches('Client and Gaming'))

    def test_recognizer_exposes_per_segment_overrides(self):
        cfg = CompanyConfigLoader()._from_dict({
            'companyCode': 'AMD',
            'segments': [
                {'segmentCode': 'client_and_gaming', 'segmentName': 'Client and Gaming'},
                {'segmentCode': 'client', 'segmentName': 'Client', 'aliases': ['Client'],
                 'level': 2, 'parentCode': 'client_and_gaming',
                 'matchExact': True, 'metricCodes': ['REVENUE']},
                {'segmentCode': 'gaming', 'segmentName': 'Gaming', 'aliases': ['Gaming'],
                 'level': 2, 'parentCode': 'client_and_gaming'},
            ],
        })
        rec = SegmentRecognizer(cfg)
        self.assertTrue(rec.isExactMatch('client'))
        self.assertEqual(rec.getSegmentConfig('client').metricCodes, ['REVENUE'])
        self.assertFalse(rec.isExactMatch('gaming'))
        self.assertIsNone(rec.getSegmentConfig('gaming').metricCodes)
        # exact matching maps child label only to the child, not the parent header
        self.assertTrue(rec.match('Client', 'client'))
        self.assertFalse(rec.match('Client and Gaming', 'client'))

    def test_config_loader_reads_overrides_from_dict(self):
        cfg = CompanyConfigLoader()._from_dict({
            'companyCode': 'AMD',
            'segments': [
                {'segmentCode': 'client', 'segmentName': 'Client',
                 'matchExact': True, 'metricCodes': ['REVENUE']},
                {'segmentCode': 'gaming', 'segmentName': 'Gaming'},
            ],
        })
        self.assertTrue(cfg.segments[0].matchExact)
        self.assertEqual(cfg.segments[0].metricCodes, ['REVENUE'])
        # missing overrides default to unchanged behavior
        self.assertFalse(cfg.segments[1].matchExact)
        self.assertIsNone(cfg.segments[1].metricCodes)


if __name__ == '__main__':
    unittest.main()
