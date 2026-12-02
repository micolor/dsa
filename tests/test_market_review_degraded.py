# -*- coding: utf-8 -*-
"""大盘复盘降级语义与超时预算的回归测试。

覆盖点：
1. 数据未取到时 Prompt 不能把缺失写成 0；
2. 模板复盘在无数据时不能给出“震荡整理”这类行情结论；
3. 结构化 payload 必须带 data_quality / degraded 标记；
4. 数据拉取与 LLM 生成都必须受时间预算约束。
"""

from __future__ import annotations

import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from src.core.market_review import _merge_market_review_data_quality
from src.market_analyzer import MarketAnalyzer, MarketIndex, MarketOverview


class _SlowDataManager:
    """每个取数调用都远超时间预算，用于验证超时降级。"""

    delay = 5.0

    def get_main_indices(self, region=None):
        time.sleep(self.delay)
        return []

    def get_market_stats(self, purpose=None):
        time.sleep(self.delay)
        return {}

    def get_sector_rankings(self, limit=5):
        time.sleep(self.delay)
        return [], []

    def get_concept_rankings(self, limit=5):
        time.sleep(self.delay)
        return [], []


class _LateConceptsDataManager:
    """概念榜在超时之后才返回，用于验证“被放弃的线程不能污染结果”。"""

    def __init__(self, delay: float = 0.4):
        self.delay = delay

    def get_main_indices(self, region=None):
        return []

    def get_market_stats(self, purpose=None):
        return {}

    def get_sector_rankings(self, limit=5):
        return [], []

    def get_concept_rankings(self, limit=5):
        time.sleep(self.delay)
        return [{"name": "late_top"}], [{"name": "late_bottom"}]


class _SlowAnalyzer:
    def is_available(self) -> bool:
        return True

    def generate_text(self, prompt, max_tokens=None, temperature=None):
        time.sleep(5)
        return "should not be used"


class MarketReviewDegradedTestCase(unittest.TestCase):
    def test_prompt_reports_missing_stats_as_unknown(self) -> None:
        analyzer = MarketAnalyzer(region="cn")
        prompt = analyzer._build_review_prompt(MarketOverview(date="2026-02-24"), [])

        self.assertNotIn("上涨: 0 家", prompt)
        self.assertIn("数据边界", prompt)
        self.assertIn("获取失败", prompt)
        self.assertIn("未知", prompt)

    def test_prompt_keeps_real_counts_when_stats_available(self) -> None:
        analyzer = MarketAnalyzer(region="cn")
        overview = MarketOverview(
            date="2026-02-24",
            up_count=3120,
            down_count=1800,
            flat_count=90,
            total_amount=9800.0,
            stats_available=True,
        )
        prompt = analyzer._build_review_prompt(overview, [])

        self.assertIn("上涨: 3120 家", prompt)
        self.assertNotIn("涨跌家数与成交额获取失败", prompt)

    def test_template_review_does_not_invent_market_mood_without_data(self) -> None:
        analyzer = MarketAnalyzer(region="cn")
        report = analyzer._generate_template_review(MarketOverview(date="2026-02-24"), [])

        self.assertIn("数据缺失", report)
        self.assertNotIn("震荡整理", report)
        self.assertNotIn("资金与情绪", report)
        self.assertNotIn("更适合等待确认", report)

    def test_template_review_uses_index_change_when_available(self) -> None:
        analyzer = MarketAnalyzer(region="cn")
        overview = MarketOverview(
            date="2026-02-24",
            indices=[MarketIndex(code="sh000001", name="上证指数", current=3200.0, change_pct=1.6)],
        )
        report = analyzer._generate_template_review(overview, [])

        self.assertIn("强势上涨", report)
        self.assertIn("数据缺失", report)
        # 有指数时只是部分降级，不能写成“不构成行情判断”
        self.assertNotIn("不构成行情判断", report)

    def test_payload_marks_data_quality_unavailable(self) -> None:
        analyzer = MarketAnalyzer(region="cn")
        overview = MarketOverview(date="2026-02-24")
        report = analyzer._generate_template_review(overview, [])
        payload = analyzer.build_market_review_payload(overview, [], report)

        self.assertEqual(payload["data_quality"]["status"], "unavailable")
        self.assertTrue(payload["degraded"])
        self.assertIn("indices", payload["data_quality"]["missing"])
        self.assertTrue(all("order" in section for section in payload["sections"]))
        self.assertNotIn("breadth", payload)

    def test_data_fetch_is_bounded_by_time_budget(self) -> None:
        analyzer = MarketAnalyzer(region="cn")
        analyzer.data_manager = _SlowDataManager()
        analyzer.config = SimpleNamespace(market_review_data_timeout_seconds=0.2)

        started = time.monotonic()
        overview = analyzer.get_market_overview()
        elapsed = time.monotonic() - started

        self.assertLess(elapsed, 2.0)
        self.assertEqual(overview.indices, [])
        self.assertFalse(overview.stats_available)
        self.assertFalse(overview.has_market_data)

    def test_concept_rankings_skip_fetch_while_source_is_cooling_down(self) -> None:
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

    def test_per_block_elapsed_is_measured_when_each_block_finishes(self) -> None:
        from src.market_analyzer import _ConcurrentTask

        slow = _ConcurrentTask("slow", lambda: time.sleep(0.25) or "slow")
        fast = _ConcurrentTask("fast", lambda: time.sleep(0.05) or "fast")
        deadline = time.monotonic() + 2
        slow.start()
        fast.start()
        # 先回收慢的、再回收快的：旧实现会把快的也记成慢的耗时。
        slow.join(deadline)
        fast.join(deadline)

        self.assertGreaterEqual(slow.elapsed_ms, 220)
        self.assertLess(fast.elapsed_ms, 180)

    def test_late_data_from_abandoned_thread_is_not_merged(self) -> None:
        analyzer = MarketAnalyzer(region="cn")
        manager = _LateConceptsDataManager(delay=0.4)
        analyzer.data_manager = manager
        analyzer.config = SimpleNamespace(market_review_data_timeout_seconds=0.1)

        overview = analyzer.get_market_overview()
        # 等被放弃的线程自己跑完：它只能写自己的 sink，不能补回 overview
        time.sleep(0.6)

        self.assertEqual(overview.top_concepts, [])
        self.assertEqual(overview.bottom_concepts, [])
        quality = analyzer._build_data_quality(overview)
        self.assertIn("concepts", quality["missing"])

    def test_llm_timeout_falls_back_to_degraded_template(self) -> None:
        analyzer = MarketAnalyzer(region="cn")
        analyzer.analyzer = _SlowAnalyzer()
        analyzer.config = SimpleNamespace(
            market_review_llm_timeout_seconds=0.2,
            market_review_data_timeout_seconds=0.2,
            litellm_model=None,
        )

        started = time.monotonic()
        report = analyzer.generate_market_review(MarketOverview(date="2026-02-24"), [])
        elapsed = time.monotonic() - started

        self.assertLess(elapsed, 2.0)
        self.assertIn("数据缺失", report)


class CombinedDataQualityTestCase(unittest.TestCase):
    def test_combined_quality_keeps_missing_blocks(self) -> None:
        merged = _merge_market_review_data_quality(
            {
                "cn": {"data_quality": {"status": "unavailable", "missing": ["indices"]}},
                "us": {"data_quality": {"status": "ok", "missing": []}},
            }
        )

        self.assertEqual(merged["status"], "partial")
        self.assertEqual(merged["missing"], ["cn:indices"])

    def test_combined_quality_all_unavailable(self) -> None:
        merged = _merge_market_review_data_quality(
            {
                "cn": {"data_quality": {"status": "unavailable", "missing": ["indices"]}},
                "us": {"data_quality": {"status": "unavailable", "missing": ["indices"]}},
            }
        )

        self.assertEqual(merged["status"], "unavailable")


if __name__ == "__main__":
    unittest.main()
