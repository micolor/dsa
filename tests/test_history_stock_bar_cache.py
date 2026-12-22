# -*- coding: utf-8 -*-
"""Regression tests for the dashboard /history/stocks response cache."""

from __future__ import annotations

import json
from datetime import datetime
from types import SimpleNamespace

from api.v1.endpoints import history as history_endpoints


class _FakeDb:
    def __init__(self, records):
        self._records = records
        self.distinct_calls = 0

    def get_analysis_history_stats(self):
        return len(self._records), max((record.id for record in self._records), default=None)

    def get_distinct_stocks_from_history(self, **_kwargs):
        self.distinct_calls += 1
        return list(self._records)

    def count_analysis_by_codes(self, _codes):
        return {}


def _record(record_id: int = 1, code: str = "600519", name: str = "贵州茅台", report_type: str = "detailed"):
    return SimpleNamespace(
        id=record_id,
        code=code,
        name=name,
        report_type=report_type,
        raw_result=json.dumps({"model_used": "deepseek-chat", "operation_advice": "buy"}),
        context_snapshot=None,
        sentiment_score=60,
        operation_advice="买入",
        created_at=datetime(2026, 1, 5, 9, 30),
    )


def setup_function() -> None:
    history_endpoints.clear_stock_bar_cache_for_tests()


def test_stock_bar_reuses_cached_response_until_history_version_changes() -> None:
    db = _FakeDb([_record()])

    first = history_endpoints.get_stock_bar(
        start_date=None,
        end_date=None,
        limit=200,
        db_manager=db,
    )
    second = history_endpoints.get_stock_bar(
        start_date=None,
        end_date=None,
        limit=200,
        db_manager=db,
    )

    assert db.distinct_calls == 1
    assert first.total == 1
    assert second.items[0].stock_code == "600519"

    # A new history row changes (count, max_id), so the next request rebuilds.
    db._records.append(_record(2, code="000001", name="平安银行"))
    third = history_endpoints.get_stock_bar(
        start_date=None,
        end_date=None,
        limit=200,
        db_manager=db,
    )
    assert db.distinct_calls == 2
    assert third.total == 2


def test_stock_bar_excludes_fund_records() -> None:
    db = _FakeDb([
        _record(1, code="600519", name="贵州茅台"),
        _record(2, code="003096", name="中欧医疗健康混合C", report_type="fund"),
    ])

    response = history_endpoints.get_stock_bar(
        start_date=None,
        end_date=None,
        limit=200,
        db_manager=db,
    )

    assert [item.stock_code for item in response.items] == ["600519"]
