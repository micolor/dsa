# -*- coding: utf-8 -*-
"""Regression tests for the dashboard /history response cache."""

from __future__ import annotations

import json
from datetime import datetime
from types import SimpleNamespace

from api.v1.endpoints import history as history_endpoints


class _FakeDb:
    def __init__(self, records):
        self._records = records
        self.paginated_calls = 0

    def get_analysis_history_stats(self):
        return len(self._records), max((record.id for record in self._records), default=None)

    def get_analysis_history_paginated(self, **_kwargs):
        self.paginated_calls += 1
        return list(self._records), len(self._records)


class _StatsFailingDb(_FakeDb):
    def get_analysis_history_stats(self):
        raise RuntimeError("stats unavailable")


def _record(record_id: int = 1, code: str = "600519", name: str = "贵州茅台"):
    return SimpleNamespace(
        id=record_id,
        query_id=f"q{record_id}",
        code=code,
        name=name,
        report_type="detailed",
        raw_result=json.dumps({"model_used": "deepseek-chat", "operation_advice": "buy"}),
        context_snapshot=None,
        sentiment_score=60,
        operation_advice="买入",
        trend_prediction="看涨",
        analysis_summary="摘要",
        created_at=datetime(2026, 1, 5, 9, 30),
    )


def _query(db, **overrides):
    params = {
        "stock_code": None,
        "report_type": None,
        "start_date": None,
        "end_date": None,
        "page": 1,
        "limit": 20,
        "db_manager": db,
    }
    params.update(overrides)
    return history_endpoints.get_history_list(**params)


def setup_function() -> None:
    history_endpoints.clear_history_list_cache_for_tests()


def test_history_list_reuses_cached_response_until_version_changes() -> None:
    db = _FakeDb([_record()])

    first = _query(db)
    second = _query(db)

    assert db.paginated_calls == 1
    assert first.total == 1
    assert second.total == 1
    assert second.items[0].stock_code == "600519"

    # A new history row changes (count, max_id), so the next request rebuilds.
    db._records.append(_record(2, code="000001", name="平安银行"))
    third = _query(db)

    assert db.paginated_calls == 2
    assert third.total == 2


def test_history_list_cache_is_skipped_when_version_query_fails() -> None:
    db = _StatsFailingDb([_record()])

    _query(db)
    _query(db)

    # Without a version signal the endpoint must keep serving fresh data.
    assert db.paginated_calls == 2


def test_history_list_cache_separates_filters_and_pages() -> None:
    db = _FakeDb([_record()])

    _query(db)
    _query(db, page=2)
    _query(db, stock_code="600519")

    assert db.paginated_calls == 3
