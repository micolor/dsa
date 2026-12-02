# -*- coding: utf-8 -*-
"""概念榜数据源失败冷却的回归测试。

概念榜只有东财一个来源，空结果时一次拓取要花 ~20s；30s 的空缓存留不住
（复盘间隔都超过它），所以失败后要在进程内冷却一段时间，避免每轮复盘都白付。
"""

from __future__ import annotations

import time
import unittest

from data_provider.base import DataFetcherManager
from src.market_analyzer import MarketAnalyzer, MarketOverview


class _EmptyConceptFetcher:
    """始终返回空结果的数据源（模拟接口限流/故障）。"""

    name = "fake-empty"

    def __init__(self) -> None:
        self.calls = 0

    def get_concept_rankings(self, n: int = 5):
        self.calls += 1
        return [], []


class _RecoveredConceptFetcher:
    """第一次空结果、之后恢复的数据源。"""

    name = "fake-recovered"

    def __init__(self) -> None:
        self.calls = 0

    def get_concept_rankings(self, n: int = 5):
        self.calls += 1
        if self.calls == 1:
            return [], []
        return [{"name": "半导体", "change_pct": 3.2}], [{"name": "银行", "change_pct": -1.1}]


def _manager_with(fetcher) -> DataFetcherManager:
    manager = DataFetcherManager.__new__(DataFetcherManager)
    manager._fetchers = [fetcher]
    return manager


class ConceptRankingsCooldownTestCase(unittest.TestCase):
    def setUp(self) -> None:
        DataFetcherManager.clear_concept_rankings_cache_for_tests()
        self._original_cooldown = DataFetcherManager._CONCEPT_RANKINGS_FAILURE_COOLDOWN_SECONDS
        self._original_empty_ttl = DataFetcherManager._CONCEPT_RANKINGS_EMPTY_CACHE_TTL_SECONDS

    def tearDown(self) -> None:
        DataFetcherManager._CONCEPT_RANKINGS_FAILURE_COOLDOWN_SECONDS = self._original_cooldown
        DataFetcherManager._CONCEPT_RANKINGS_EMPTY_CACHE_TTL_SECONDS = self._original_empty_ttl
        DataFetcherManager.clear_concept_rankings_cache_for_tests()

    def test_empty_result_enters_cooldown_and_skips_the_next_fetch(self) -> None:
        fetcher = _EmptyConceptFetcher()
        manager = _manager_with(fetcher)

        self.assertEqual(manager.get_concept_rankings(5), ([], []))
        self.assertEqual(fetcher.calls, 1)
        self.assertGreater(DataFetcherManager.concept_rankings_cooldown_remaining(), 0)

        # 冷却期内不再重试：空缓存早就过期了，真正拦住它的是冷却。
        time.sleep(0.05)
        self.assertEqual(manager.get_concept_rankings(5), ([], []))
        self.assertEqual(fetcher.calls, 1)

    def test_fetch_resumes_after_cooldown_expires(self) -> None:
        DataFetcherManager._CONCEPT_RANKINGS_FAILURE_COOLDOWN_SECONDS = 0.05
        # 空结果本身也会进 30s 缓存；这里把两者一起缩短，只验证“冷却到期后恢复拓取”。
        DataFetcherManager._CONCEPT_RANKINGS_EMPTY_CACHE_TTL_SECONDS = 0.05
        fetcher = _EmptyConceptFetcher()
        manager = _manager_with(fetcher)

        manager.get_concept_rankings(5)
        self.assertEqual(fetcher.calls, 1)

        time.sleep(0.12)
        manager.get_concept_rankings(5)
        self.assertEqual(fetcher.calls, 2)

    def test_success_clears_the_cooldown(self) -> None:
        DataFetcherManager._CONCEPT_RANKINGS_FAILURE_COOLDOWN_SECONDS = 0.05
        DataFetcherManager._CONCEPT_RANKINGS_EMPTY_CACHE_TTL_SECONDS = 0.05
        fetcher = _RecoveredConceptFetcher()
        manager = _manager_with(fetcher)

        self.assertEqual(manager.get_concept_rankings(5), ([], []))
        self.assertGreater(DataFetcherManager.concept_rankings_cooldown_remaining(), 0)

        time.sleep(0.12)
        top, bottom = manager.get_concept_rankings(5)
        self.assertEqual(top[0]["name"], "半导体")
        self.assertEqual(bottom[0]["name"], "银行")
        self.assertEqual(DataFetcherManager.concept_rankings_cooldown_remaining(), 0)

    def test_cooldown_is_shared_across_manager_instances(self) -> None:
        fetcher = _EmptyConceptFetcher()
        first = _manager_with(fetcher)
        second = _manager_with(fetcher)

        first.get_concept_rankings(5)
        second.get_concept_rankings(5)

        self.assertEqual(fetcher.calls, 1)


class MarketAnalyzerCooldownSkipTestCase(unittest.TestCase):
    """大盘复盘取概念榜时也应尊重冷却，而不是先等一次拓取超时。"""

    def test_concept_block_is_skipped_while_source_is_cooling_down(self) -> None:
        class _CoolingManager:
            def __init__(self) -> None:
                self.calls = 0

            def concept_rankings_cooldown_remaining(self) -> float:
                return 120.0

            def get_concept_rankings(self, n: int = 5):
                self.calls += 1
                return [], []

        analyzer = MarketAnalyzer(region="cn")
        analyzer.data_manager = _CoolingManager()

        analyzer._get_concept_rankings(MarketOverview(date="2026-02-24"))

        self.assertEqual(analyzer.data_manager.calls, 0)

    def test_concept_block_still_runs_for_managers_without_cooldown_support(self) -> None:
        class _PlainManager:
            def __init__(self) -> None:
                self.calls = 0

            def get_concept_rankings(self, n: int = 5):
                self.calls += 1
                return [{"name": "半导体"}], []

        analyzer = MarketAnalyzer(region="cn")
        analyzer.data_manager = _PlainManager()
        overview = MarketOverview(date="2026-02-24")

        analyzer._get_concept_rankings(overview)

        self.assertEqual(analyzer.data_manager.calls, 1)
        self.assertEqual(overview.top_concepts[0]["name"], "半导体")


if __name__ == "__main__":
    unittest.main()
