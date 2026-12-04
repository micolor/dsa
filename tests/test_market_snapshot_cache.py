# -*- coding: utf-8 -*-
"""大盘快照（指数 / 涨跌统计 / 板块榜）共享缓存的回归测试。

一轮大盘复盘里这三块各要 10~25s，而复盘本身是分钟级触发；60s 内复用同一份结果
不会影响判断，却能省掉重复取数。空结果不缓存，避免一次抖动把后面一分钟变成“没数据”。
"""

from __future__ import annotations

import time
import unittest

from data_provider.base import DataFetcherManager


class _CountingFetcher:
    name = "counting"
    priority = 1

    def __init__(self, indices=None, stats=None, sectors=None) -> None:
        self.indices = indices if indices is not None else [{"code": "000001", "name": "上证指数"}]
        self.stats = stats if stats is not None else {"up_count": 3000, "down_count": 1500}
        self.sectors = sectors if sectors is not None else ([{"name": "半导体"}], [{"name": "银行"}])
        self.index_calls = 0
        self.stats_calls = 0
        self.sector_calls = 0

    def get_main_indices(self, region="cn"):
        self.index_calls += 1
        return self.indices

    def get_market_stats(self):
        self.stats_calls += 1
        return self.stats

    def get_sector_rankings(self, n):
        self.sector_calls += 1
        return self.sectors


class MarketSnapshotCacheTestCase(unittest.TestCase):
    def setUp(self) -> None:
        DataFetcherManager.clear_market_snapshot_cache_for_tests()
        self._original_ttl = DataFetcherManager._MARKET_SNAPSHOT_CACHE_TTL_SECONDS

    def tearDown(self) -> None:
        DataFetcherManager._MARKET_SNAPSHOT_CACHE_TTL_SECONDS = self._original_ttl
        DataFetcherManager.clear_market_snapshot_cache_for_tests()

    def _manager(self, fetcher) -> DataFetcherManager:
        manager = DataFetcherManager.__new__(DataFetcherManager)
        manager._fetchers = [fetcher]
        manager._get_tickflow_fetcher = lambda: None
        return manager

    def test_main_indices_are_served_from_the_shared_cache(self) -> None:
        fetcher = _CountingFetcher()
        first = self._manager(fetcher)
        second = self._manager(fetcher)

        first.get_main_indices("cn")
        second.get_main_indices("cn")

        self.assertEqual(fetcher.index_calls, 1)

    def test_market_stats_are_served_from_the_shared_cache(self) -> None:
        fetcher = _CountingFetcher()
        manager = self._manager(fetcher)

        manager.get_market_stats(purpose="test")
        manager.get_market_stats(purpose="test")

        self.assertEqual(fetcher.stats_calls, 1)

    def test_sector_rankings_are_served_from_the_shared_cache(self) -> None:
        fetcher = _CountingFetcher()
        manager = self._manager(fetcher)

        manager.get_sector_rankings(5)
        manager.get_sector_rankings(5)

        self.assertEqual(fetcher.sector_calls, 1)

    def test_empty_results_are_not_cached(self) -> None:
        fetcher = _CountingFetcher(sectors=([], []))
        manager = self._manager(fetcher)

        manager.get_sector_rankings(5)
        manager.get_sector_rankings(5)

        self.assertEqual(fetcher.sector_calls, 2)

    def test_cache_expires_after_the_ttl(self) -> None:
        DataFetcherManager._MARKET_SNAPSHOT_CACHE_TTL_SECONDS = 0.05
        fetcher = _CountingFetcher()
        manager = self._manager(fetcher)

        manager.get_market_stats()
        time.sleep(0.1)
        manager.get_market_stats()

        self.assertEqual(fetcher.stats_calls, 2)

    def test_cached_value_is_a_copy(self) -> None:
        fetcher = _CountingFetcher(indices=[{"code": "000001", "name": "上证指数"}])
        manager = self._manager(fetcher)

        first = manager.get_main_indices("cn")
        first[0]["code"] = "tampered"

        second = manager.get_main_indices("cn")
        self.assertEqual(second[0]["code"], "000001")


if __name__ == "__main__":
    unittest.main()
