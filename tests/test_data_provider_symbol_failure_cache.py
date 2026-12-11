# -*- coding: utf-8 -*-
"""Regression tests for per-symbol failure caching and breaker isolation."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import patch

import pytest

from data_provider.base import BaseFetcher, DataFetchError, DataFetcherManager


class _FailingFetcher(BaseFetcher):
    def __init__(self, name: str, error: str) -> None:
        self.name = name
        self.priority = 1
        self.error = error
        self.calls = []

    def _fetch_raw_data(self, stock_code, start_date, end_date):
        raise NotImplementedError

    def _normalize_data(self, df, stock_code):
        raise NotImplementedError

    def get_daily_data(self, stock_code, start_date=None, end_date=None, days=30):
        self.calls.append(stock_code)
        raise DataFetchError(self.error)


def setup_function() -> None:
    DataFetcherManager.clear_symbol_failure_cache_for_tests()
    DataFetcherManager.clear_daily_reconciliation_cache_for_tests()


def test_symbol_lookup_error_markers_are_recognized() -> None:
    assert DataFetcherManager._is_symbol_lookup_error("无法确定股票 006229 的市场")
    assert DataFetcherManager._is_symbol_lookup_error("Symbol not found: XYZ")
    assert not DataFetcherManager._is_symbol_lookup_error("HTTPSConnectionPool timeout")


def test_symbol_failure_cache_round_trip_and_expiry() -> None:
    DataFetcherManager._cache_symbol_failure("006229", "cn", "all sources failed")
    assert DataFetcherManager._get_cached_symbol_failure("006229", "cn") == "all sources failed"

    with patch.object(DataFetcherManager, "_SYMBOL_FAILURE_CACHE_TTL_SECONDS", 0.0):
        assert DataFetcherManager._get_cached_symbol_failure("006229", "cn") is None


def test_record_daily_source_failure_skips_symbol_lookup_errors() -> None:
    fetcher = SimpleNamespace(name="BaostockFetcher")
    with patch.object(
        DataFetcherManager,
        "_get_daily_source_health",
        side_effect=AssertionError("symbol errors must not touch the breaker"),
    ):
        DataFetcherManager._record_daily_source_failure(
            fetcher,
            "cn",
            "无法确定股票 006229 的市场，默认使用深市",
        )


def test_daily_reconciliation_is_deduplicated_per_window() -> None:
    assert DataFetcherManager._should_reconcile_daily(
        "600519", "cn", None, None, 30, "AkshareFetcher", "EfinanceFetcher"
    )
    assert not DataFetcherManager._should_reconcile_daily(
        "600519", "cn", None, None, 30, "AkshareFetcher", "EfinanceFetcher"
    )
    # A different window/source pair is a different check.
    assert DataFetcherManager._should_reconcile_daily(
        "600519", "cn", None, None, 60, "AkshareFetcher", "EfinanceFetcher"
    )


@patch("src.config.get_config")
@patch("data_provider.base.record_provider_run_started")
@patch("data_provider.base.record_provider_run")
def test_all_symbol_errors_are_negatively_cached(_run, _started, mock_config) -> None:
    mock_config.return_value = SimpleNamespace(data_quality_reconciliation_enabled=False)
    fetcher = _FailingFetcher("AkshareFetcher", "无法确定股票 006229 的市场")
    manager = DataFetcherManager(fetchers=[fetcher])

    with pytest.raises(DataFetchError):
        manager.get_daily_data("006229")
    with pytest.raises(DataFetchError):
        manager.get_daily_data("006229")

    # The second call is served by the negative cache, not the provider.
    assert fetcher.calls == ["006229"]


@patch("src.config.get_config")
@patch("data_provider.base.record_provider_run_started")
@patch("data_provider.base.record_provider_run")
def test_network_errors_are_not_negatively_cached(_run, _started, mock_config) -> None:
    mock_config.return_value = SimpleNamespace(data_quality_reconciliation_enabled=False)
    fetcher = _FailingFetcher("AkshareFetcher", "HTTPSConnectionPool timeout")
    manager = DataFetcherManager(fetchers=[fetcher])

    with pytest.raises(DataFetchError):
        manager.get_daily_data("600519")
    with pytest.raises(DataFetchError):
        manager.get_daily_data("600519")

    # A source outage says nothing about the symbol; retries must still happen.
    assert fetcher.calls == ["600519", "600519"]
