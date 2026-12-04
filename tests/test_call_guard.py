# -*- coding: utf-8 -*-
"""`call_with_deadline` 的行为约束。

akshare / pytdx 的底层请求不暴露 timeout，这里靠守护线程兜底：
正常返回要原样透传，异常要原样抛出（保持原来的 try/except 语义），
只有“迟迟不返回”才降级成默认值。
"""

from __future__ import annotations

import time
import unittest

from data_provider.call_guard import call_with_deadline


class CallWithDeadlineTestCase(unittest.TestCase):
    def test_returns_value_when_call_finishes_in_time(self) -> None:
        self.assertEqual(
            call_with_deadline(lambda x: x * 2, 21, timeout_seconds=1.0, description="fast"),
            42,
        )

    def test_returns_default_when_call_exceeds_the_deadline(self) -> None:
        def _slow() -> str:
            time.sleep(0.5)
            return "too late"

        started = time.monotonic()
        result = call_with_deadline(_slow, timeout_seconds=0.05, description="slow", default="fallback")
        elapsed = time.monotonic() - started

        self.assertEqual(result, "fallback")
        # 不能在超时时间之外继续等被放弃的调用。
        self.assertLess(elapsed, 0.4)

    def test_propagates_exceptions_to_the_caller(self) -> None:
        def _boom() -> None:
            raise ValueError("upstream broke")

        with self.assertRaises(ValueError):
            call_with_deadline(_boom, timeout_seconds=1.0, description="boom")

    def test_non_positive_timeout_calls_directly(self) -> None:
        calls = []

        def _record() -> str:
            calls.append(1)
            return "direct"

        self.assertEqual(call_with_deadline(_record, timeout_seconds=0, description="no-timeout"), "direct")
        self.assertEqual(calls, [1])


if __name__ == "__main__":
    unittest.main()
