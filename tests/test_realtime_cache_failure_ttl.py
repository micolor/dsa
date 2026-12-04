# -*- coding: utf-8 -*-
"""实时行情「负缓存」时长的回归测试。

东财全量行情接口一旦失败，旧实现会把空 DataFrame 按 20 分钟（1200s）缓存，
一次接口抖动就能让后续所有分析都拿不到行情。失败只留 30s 负缓存，
成功仍是 20 分钟。
"""

from __future__ import annotations

import sys
import types
import unittest
from unittest.mock import patch

from data_provider import akshare_fetcher


class _StubAkshare(types.ModuleType):
    def __init__(self, behaviour) -> None:
        super().__init__("akshare")
        self._behaviour = behaviour

    def stock_zh_a_spot_em(self):
        return self._behaviour()


class RealtimeCacheFailureTtlTestCase(unittest.TestCase):
    def setUp(self) -> None:
        akshare_fetcher._realtime_cache["data"] = None
        akshare_fetcher._realtime_cache["timestamp"] = 0
        akshare_fetcher._realtime_cache["ttl"] = akshare_fetcher._REALTIME_CACHE_TTL_SECONDS

    def tearDown(self) -> None:
        akshare_fetcher._realtime_cache["data"] = None
        akshare_fetcher._realtime_cache["timestamp"] = 0
        akshare_fetcher._realtime_cache["ttl"] = akshare_fetcher._REALTIME_CACHE_TTL_SECONDS

    def _run(self, behaviour):
        fetcher = akshare_fetcher.AkshareFetcher.__new__(akshare_fetcher.AkshareFetcher)
        fetcher._set_random_user_agent = lambda: None
        fetcher._enforce_rate_limit = lambda: None
        stub = _StubAkshare(behaviour)
        with patch.dict(sys.modules, {"akshare": stub}), \
             patch.object(akshare_fetcher.time, "sleep", lambda *_: None):
            result = fetcher._get_stock_realtime_quote_em("600519")
        return result

    def test_failure_uses_a_short_negative_cache(self) -> None:
        def _boom():
            raise RuntimeError("upstream down")

        self.assertIsNone(self._run(_boom))
        self.assertEqual(
            akshare_fetcher._realtime_cache["ttl"],
            akshare_fetcher._REALTIME_CACHE_FAILURE_TTL_SECONDS,
        )
        self.assertLess(akshare_fetcher._REALTIME_CACHE_FAILURE_TTL_SECONDS, 120)

    def test_success_keeps_the_full_ttl(self) -> None:
        import pandas as pd

        def _ok():
            return pd.DataFrame([{
                "代码": "600519",
                "名称": "贵州茅台",
                "最新价": 1500.0,
                "涨跌幅": 1.2,
                "涨跌额": 18.0,
                "成交量": 1000,
                "成交额": 1500000.0,
                "今开": 1490.0,
                "最高": 1510.0,
                "最低": 1485.0,
                "昨收": 1482.0,
                "换手率": 0.8,
                "市盈率-动态": 30.0,
                "市净率": 8.0,
                "总市值": 1.9e12,
                "流通市值": 1.9e12,
                "量比": 1.1,
            }])

        self.assertIsNotNone(self._run(_ok))
        self.assertEqual(
            akshare_fetcher._realtime_cache["ttl"],
            akshare_fetcher._REALTIME_CACHE_TTL_SECONDS,
        )


if __name__ == "__main__":
    unittest.main()
