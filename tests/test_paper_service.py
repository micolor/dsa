# -*- coding: utf-8 -*-
"""Service tests for the paper-trading engine."""

from __future__ import annotations

import json
import os
import time
from datetime import date, datetime, timedelta
from unittest import mock

import pandas as pd
import pytest

from src.config import Config
from src.services import paper_notify as ps_notify
from src.services import paper_service as ps
from src.services.paper_service import PaperService, clear_bar_cache_for_tests
from src.storage import DatabaseManager, DecisionSignalRecord, PaperPositionRecord, utc_naive_now


def setup_function(_function):
    # The per-stock bar cache is a shared module-level cache keyed by stock code;
    # clear it so each test's seeded daily data is isolated (tests reuse "600519").
    clear_bar_cache_for_tests()


# Pinned so the cash assertions below do not depend on an ambient .env turning
# fees off, changing the commission rate, or adding slippage.
_FEE_ENV = {
    "PAPER_FEE_ENABLED": "true",
    "PAPER_FEE_COMMISSION_RATE": "0.00025",
    "PAPER_FEE_SLIPPAGE_BPS": "0",
}


@pytest.fixture()
def isolated_db(tmp_path):
    old_database_path = os.environ.get("DATABASE_PATH")
    old_fee_env = {key: os.environ.get(key) for key in _FEE_ENV}
    db_path = tmp_path / "paper_service.db"
    os.environ["DATABASE_PATH"] = str(db_path)
    os.environ.update(_FEE_ENV)
    Config.reset_instance()
    DatabaseManager.reset_instance()
    db = DatabaseManager.get_instance()
    try:
        yield db
    finally:
        DatabaseManager.reset_instance()
        Config.reset_instance()
        for key, value in old_fee_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        if old_database_path is None:
            os.environ.pop("DATABASE_PATH", None)
        else:
            os.environ["DATABASE_PATH"] = old_database_path


@pytest.fixture()
def service(isolated_db):
    return PaperService(isolated_db)


def _service_with_fee_env(db, **env) -> PaperService:
    """Build a service with overridden fee env vars.

    `Config.get_instance()` is lazy, so setting the env before constructing the
    service is enough for the new settings to take effect.
    """
    os.environ.update({key: str(value) for key, value in env.items()})
    Config.reset_instance()
    return PaperService(db)


def _seed_daily(db, code, d, o, h, l, c):
    df = pd.DataFrame([{
        "date": d,
        "open": o, "high": h, "low": l, "close": c,
        "volume": 0, "amount": 0.0, "pct_chg": 0.0,
        "ma5": c, "ma10": c, "ma20": c, "volume_ratio": 1.0,
    }])
    db.save_daily_data(df, code, "test")


def _make_signal(db, action="buy", code="600519", entry_high=100.0, stop_loss=95.0,
                 target_price=115.0, created_at=None, market="cn", score=88,
                 metadata_json=None):
    with db.get_session() as session:
        row = DecisionSignalRecord(
            stock_code=code,
            stock_name="贵州茅台",
            market=market,
            source_type="analysis",
            source_agent="test",
            source_report_id=1001,
            trace_id="trace-x",
            market_phase="intraday",
            trigger_source="api",
            action=action,
            action_label=action,
            confidence=0.8,
            score=score,
            horizon="3d",
            entry_low=98.0,
            entry_high=entry_high,
            stop_loss=stop_loss,
            target_price=target_price,
            status="active",
            created_at=created_at or utc_naive_now(),
            metadata_json=metadata_json,
        )
        session.add(row)
        session.commit()
        session.refresh(row)
        return row


def test_process_signal_opens_position(isolated_db, service):
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))

    result = service.process_signal(sig.id)
    assert result["disposition"] == "opened"

    positions = service.get_positions(service.get_or_create_account()["account_id"])
    open_pos = next(p for p in positions if p["status"] == "open")
    assert open_pos["quantity"] == 2000  # 20% of 1e6 / 100
    # 成交 2000 @ 100 = 200,000：佣金 max(200000*0.00025, 5) = 50，过户费 200000*0.00001 = 2，
    # 买入不收印花税。成本价含费：(200000 + 52) / 2000 = 100.026。
    assert open_pos["avg_cost"] == pytest.approx(100.026)

    snapshot = service.get_snapshot(service.get_or_create_account()["account_id"])
    assert snapshot["cash"] == 1000000.0 - 200000.0 - 52.0


def test_same_day_sell_is_blocked_by_t_plus_one(isolated_db, service):
    """A 股 T+1：当日买入的股份当日不可卖，卖出信号要记成 t_plus_one 而不是成交。"""
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    buy_sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))
    assert service.process_signal(buy_sig.id)["disposition"] == "opened"

    # 同一天又来一条减仓信号（另一轮分析或回填重放都可能造出来）
    reduce_sig = _make_signal(isolated_db, action="reduce", created_at=datetime(2026, 1, 5))
    result = service.process_signal(reduce_sig.id)

    assert result["disposition"] == "t_plus_one"
    account_id = service.get_or_create_account()["account_id"]
    open_positions = [p for p in service.get_positions(account_id) if p["status"] == "open"]
    assert len(open_positions) == 1
    assert open_positions[0]["quantity"] == 2000, "T+1 被拒后仓位数量不得变化"
    assert service.get_trades(account_id)["total"] == 1, "不应产生卖单"

    # 次日就可以卖：T+1 只锁当日
    d2 = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", d2, 100, 100, 100, 100)
    next_day_sig = _make_signal(isolated_db, action="reduce", created_at=datetime(2026, 1, 6))
    assert service.process_signal(next_day_sig.id)["disposition"] in {"reduced", "closed"}


def test_same_day_sell_is_allowed_for_t_plus_zero_markets(isolated_db, service):
    """T+1 只适用于 A 股；港股/美股是 T+0，当日买入后可以立刻卖出。"""
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "00700", d1, 100, 100, 100, 100)
    buy_sig = _make_signal(
        isolated_db,
        action="buy",
        code="00700",
        market="hk",
        entry_high=100.0,
        created_at=datetime(2026, 1, 5),
    )
    assert service.process_signal(buy_sig.id)["disposition"] == "opened"

    reduce_sig = _make_signal(
        isolated_db,
        action="reduce",
        code="00700",
        market="hk",
        created_at=datetime(2026, 1, 5),
    )
    result = service.process_signal(reduce_sig.id)
    assert result["disposition"] in {"reduced", "closed"}


def test_min_commission_is_configurable(isolated_db, monkeypatch):
    """A 股最低佣金可由 PAPER_MIN_COMMISSION 覆盖（不少券商已免 5 元）。"""
    amount = 14098.0

    default_service = PaperService(isolated_db)
    # 默认：max(14098*0.00025, 5) + 过户费 0.141 = 5.14
    assert default_service._fee_for(amount, "buy", "cn") == pytest.approx(5.14)

    monkeypatch.setenv("PAPER_MIN_COMMISSION", "0")
    Config.reset_instance()
    no_floor_service = PaperService(isolated_db)
    # 免 5 元：14098*0.00025 + 过户费 0.141 = 3.67
    assert no_floor_service._fee_for(amount, "buy", "cn") == pytest.approx(3.67)
    # 港股/美股的最低佣金是各自模板值，不受 A 股配置影响
    assert no_floor_service._fee_for(amount, "sell", "us") == pytest.approx(round(amount * 0.00025, 2))


def test_unavailable_reason_is_reported(isolated_db, service, monkeypatch):
    """data_unavailable 要带并入 API 的 reason，而不是只给一个计数。"""
    monkeypatch.setenv("PAPER_BAR_FILL_ENABLED", "true")
    monkeypatch.setattr(ps, "_BAR_FILL_MAX_AGE_DAYS", 365 * 5)
    monkeypatch.setattr(ps, "_BAR_FILL_TIMEOUT_SECONDS", 0.2)
    d1 = date(2026, 1, 5)
    sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))

    class _EmptyManager:
        def get_daily_data(self, **kwargs):
            return pd.DataFrame(), "EmptySource"

    monkeypatch.setattr("data_provider.base.DataFetcherManager", _EmptyManager)

    result = service.process_signal(sig.id)
    assert result["status"] == "data_unavailable"
    assert result["reason"] == "fill_failed"

    # 自动交易汇总要把成因一起给出来
    service2 = PaperService(isolated_db)
    summary = service2.auto_trade_once(now=datetime(2026, 1, 5, 18, 0))
    assert summary["unavailable"] >= 1
    assert summary["unavailable_reasons"].get("fill_failed", 0) >= 1


def test_closed_position_realized_pnl_deducts_sell_fees(isolated_db, service):
    """已实现盈亏 = 卖出净回款（扣卖出费）− 买入含费成本，不能只看价差。

    回归场景：前端原来用 `(close - avg_cost) * quantity` 估算，`avg_cost` 含买入费但
    卖出侧的佣金/印花税没人扣，累计已实现盈亏每笔多算一份卖出费（实测差 38.18 元）。
    """
    d1 = date(2026, 1, 5)
    d2 = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    _seed_daily(isolated_db, "600519", d2, 110, 110, 110, 110)

    buy_sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))
    assert service.process_signal(buy_sig.id)["disposition"] == "opened"
    sell_sig = _make_signal(isolated_db, action="sell", created_at=datetime(2026, 1, 6))
    assert service.process_signal(sell_sig.id)["disposition"] == "closed"

    account_id = service.get_or_create_account()["account_id"]
    closed = [p for p in service.get_positions(account_id) if p["status"] == "closed"]
    assert len(closed) == 1
    trades = service.get_trades(account_id)["items"]

    expected = round(
        sum(t["amount"] - t["fee"] for t in trades if t["side"] == "sell")
        - sum(t["amount"] + t["fee"] for t in trades if t["side"] == "buy"),
        2,
    )
    assert closed[0]["realized_pnl"] == pytest.approx(expected)
    assert closed[0]["realized_pnl_pct"] == pytest.approx(
        round(expected / sum(t["amount"] + t["fee"] for t in trades if t["side"] == "buy") * 100, 2)
    )

    # 价差口径（不扣卖出费）必然更大：差值就是卖出费
    price_only = round((closed[0]["current_price"] - closed[0]["avg_cost"]) * closed[0]["quantity"], 2)
    sell_fee = round(sum(t["fee"] for t in trades if t["side"] == "sell"), 2)
    assert price_only - expected == pytest.approx(sell_fee, abs=0.01)


def test_reopening_same_stock_keeps_closed_position_pnl_isolated(isolated_db, service):
    """同一代码重新开仓，不能改写上一笔已平仓记录的盈亏。

    旧实现按股票代码聚合账户全部买卖流水，第二次开仓的买入成本会被算进第一次
    已平仓的 realized_pnl，导致历史盈亏随新开仓不断变化。
    """
    d1, d2, d3, d4 = (date(2026, 1, 5) + timedelta(days=offset) for offset in range(4))
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    _seed_daily(isolated_db, "600519", d2, 110, 110, 110, 110)
    _seed_daily(isolated_db, "600519", d3, 120, 120, 120, 120)
    _seed_daily(isolated_db, "600519", d4, 130, 130, 130, 130)

    buy1 = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))
    assert service.process_signal(buy1.id)["disposition"] == "opened"
    sell1 = _make_signal(isolated_db, action="sell", created_at=datetime(2026, 1, 6))
    assert service.process_signal(sell1.id)["disposition"] == "closed"
    buy2 = _make_signal(isolated_db, action="buy", entry_high=120.0, created_at=datetime(2026, 1, 7))
    assert service.process_signal(buy2.id)["disposition"] == "opened"
    sell2 = _make_signal(isolated_db, action="sell", created_at=datetime(2026, 1, 8))
    assert service.process_signal(sell2.id)["disposition"] == "closed"

    account_id = service.get_or_create_account()["account_id"]
    trades = service.get_trades(account_id, page=1, limit=100)["items"]

    def lifecycle_pnl(buy_day: date, sell_day: date) -> float:
        buy_cost = sum(
            t["amount"] + t["fee"]
            for t in trades
            if t["side"] == "buy" and t["trade_date"] == buy_day.isoformat()
        )
        sell_net = sum(
            t["amount"] - t["fee"]
            for t in trades
            if t["side"] == "sell" and t["trade_date"] == sell_day.isoformat()
        )
        return round(sell_net - buy_cost, 2)

    expected_first = lifecycle_pnl(d1, d2)
    expected_second = lifecycle_pnl(d3, d4)

    closed = [p for p in service.get_positions(account_id) if p["status"] == "closed"]
    assert len(closed) == 2
    first = next(p for p in closed if p["avg_cost"] < 105)
    second = next(p for p in closed if p["avg_cost"] > 115)
    assert first["realized_pnl"] == pytest.approx(expected_first)
    assert second["realized_pnl"] == pytest.approx(expected_second)
    assert first["realized_pnl"] != pytest.approx(second["realized_pnl"])

    # 旧数据没有持久化的 realized 字段时，按本行自己的均价/平仓价回退，
    # 而不是重新拾起按代码聚合的旧口径。
    rows = [p for p in service.paper_repo.list_positions(account_id) if p.status == "closed"]
    first_row = next(p for p in rows if (p.avg_cost or 0) < 105)
    with isolated_db.get_session() as session:
        row = session.get(PaperPositionRecord, first_row.id)
        row.realized_pnl = None
        row.realized_cost_basis = None
        session.commit()
    refreshed = next(
        p for p in service.get_positions(account_id)
        if p["status"] == "closed" and p["avg_cost"] < 105
    )
    assert refreshed["realized_pnl"] == pytest.approx(expected_first)


def test_process_signal_dedup(isolated_db, service):
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))

    first = service.process_signal(sig.id)
    second = service.process_signal(sig.id)
    assert first["disposition"] == "opened"
    assert second["status"] == "skipped"


def test_auto_trade_orders_buys_by_score_and_is_idempotent(isolated_db, service):
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    _seed_daily(isolated_db, "000001", d1, 10, 10, 10, 10)
    low = _make_signal(
        isolated_db, action="buy", code="600519", entry_high=100.0,
        created_at=datetime(2026, 1, 5, 1, 0), score=60,
    )
    high = _make_signal(
        isolated_db, action="buy", code="000001", entry_high=10.0,
        stop_loss=9.0, target_price=12.0,
        created_at=datetime(2026, 1, 5, 1, 0), score=90,
    )

    result = service.auto_trade_once(
        service.get_or_create_account()["account_id"],
        lookback_days=7,
        now=datetime(2026, 1, 5, 9, 0),
    )

    assert result["signals_seen"] == 2
    assert result["processed"] == 2
    assert [item["signal_id"] for item in result["results"]] == [high.id, low.id]
    account_id = service.get_or_create_account()["account_id"]
    trades = service.get_trades(account_id)["items"]
    assert {trade["stock_code"] for trade in trades} == {"000001", "600519"}
    # 成交流水带记录时间（UTC、带时区），前端据此显示具体时分。
    created_at = trades[0]["created_at"]
    assert created_at and datetime.fromisoformat(created_at).tzinfo is not None

    second = service.auto_trade_once(
        account_id,
        lookback_days=7,
        now=datetime(2026, 1, 5, 10, 0),
    )
    assert second["processed"] == 0
    assert second["skipped"] == 2


def test_auto_trade_continues_after_one_signal_failure(isolated_db, service, monkeypatch):
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    first = _make_signal(
        isolated_db, action="buy", code="600519", entry_high=100.0,
        created_at=datetime(2026, 1, 5, 1, 0), score=90,
    )
    second = _make_signal(
        isolated_db, action="buy", code="000001", entry_high=10.0,
        stop_loss=9.0, target_price=12.0,
        created_at=datetime(2026, 1, 5, 1, 0), score=80,
    )
    _seed_daily(isolated_db, "000001", d1, 10, 10, 10, 10)

    original = service.process_signal
    calls: list[int] = []

    def flaky(signal_id: int, account_id=None):
        calls.append(signal_id)
        if len(calls) == 1:
            raise RuntimeError("boom")
        return original(signal_id, account_id=account_id)

    monkeypatch.setattr(service, "process_signal", flaky)
    result = service.auto_trade_once(
        service.get_or_create_account()["account_id"],
        lookback_days=7,
        now=datetime(2026, 1, 5, 9, 0),
    )

    assert result["errors"] == 1
    assert result["processed"] == 1
    assert [item["status"] for item in result["results"]] == ["error", "processed"]
    assert calls == [first.id, second.id]


def test_auto_buy_screening_run_buys_top_candidates_and_is_idempotent(isolated_db, service):
    d = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", d, 100, 100, 100, 100)
    _seed_daily(isolated_db, "000001", d, 10, 10, 10, 10)
    account_id = service.get_or_create_account()["account_id"]
    run = {
        "run_id": "screen-run-1",
        "strategy": "capital_heat",
        "market": "cn",
        "candidates": [
            {"rank": 1, "code": "600519", "name": "贵州茅台", "score": 88, "price": 100.0,
             "llm_score": 88.0, "llm_confidence": 0.8, "reason": "量价同步", "risk_flags": ["高估值"]},
            {"rank": 2, "code": "000001", "name": "平安银行", "score": 80, "price": 10.0,
             "llm_score": 82.0, "llm_confidence": 0.7},
            {"rank": 3, "code": "000002", "name": "万科A", "score": 70, "price": 8.0,
             "llm_score": 70.0},
        ],
    }

    result = service.auto_buy_screening_run(run, top_n=2, now=datetime(2026, 1, 5, 17, 0))

    assert result["status"] == "ok"
    assert result["candidates"] == 2
    assert result["signals_created"] == 2
    assert result["processed"] == 2
    positions = {p["stock_code"] for p in service.get_positions(account_id)}
    assert positions == {"600519", "000001"}
    trades = service.get_trades(account_id)["items"]
    assert len(trades) == 2
    assert all(trade["side"] == "buy" for trade in trades)

    # Screening signals keep their bracket as percentages so the paper account
    # can re-anchor it to whatever price the later fill actually gets.
    signal_rows, _ = service.decision_repo.list(page=1, page_size=10)
    for row in signal_rows:
        metadata = json.loads(row.metadata_json)
        assert metadata["stop_loss_pct"] == 0.05
        assert metadata["take_profit_pct"] == 0.10
        assert metadata["llm_score"] >= 80.0

    # Re-running the same screening run must not create new signals or trades.
    again = service.auto_buy_screening_run(run, top_n=2, now=datetime(2026, 1, 5, 17, 30))

    assert again["signals_created"] == 0
    assert again["skipped"] == 2
    assert len(service.get_trades(account_id)["items"]) == 2


def test_auto_buy_screening_run_skips_low_or_missing_llm_scores(isolated_db, service):
    d = date(2026, 1, 6)
    for code, price in (("600519", 100.0), ("000001", 10.0), ("000002", 8.0)):
        _seed_daily(isolated_db, code, d, price, price, price, price)
    account_id = service.get_or_create_account()["account_id"]
    run = {
        "run_id": "screen-run-quality",
        "strategy": "capital_heat",
        "market": "cn",
        "candidates": [
            {"rank": 1, "code": "600519", "name": "贵州茅台", "score": 70, "price": 100.0,
             "llm_score": 79.9},
            {"rank": 2, "code": "000001", "name": "平安银行", "score": 75, "price": 10.0,
             "llm_score": 80.0},
            {"rank": 3, "code": "000002", "name": "万科A", "score": 72, "price": 8.0},
        ],
    }

    result = service.auto_buy_screening_run(run, top_n=3, now=datetime(2026, 1, 5, 17, 0))

    assert result["candidates"] == 1
    assert result["signals_created"] == 1
    assert result["processed"] == 1
    positions = service.get_positions(account_id)
    assert [p["stock_code"] for p in positions if p["status"] == "open"] == ["000001"]


def test_max_positions_blocks_new_open_but_not_add(isolated_db, service):
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    _seed_daily(isolated_db, "000001", d1, 10, 10, 10, 10)
    service.max_positions = 1
    account_id = service.get_or_create_account()["account_id"]

    first = _make_signal(isolated_db, action="buy", code="600519", entry_high=100.0,
                         created_at=datetime(2026, 1, 5))
    assert service.process_signal(first.id)["disposition"] == "opened"

    second = _make_signal(isolated_db, action="buy", code="000001", entry_high=10.0,
                          created_at=datetime(2026, 1, 5))
    result = service.process_signal(second.id)
    assert result["disposition"] == "max_positions"
    open_codes = [p["stock_code"] for p in service.get_positions(account_id) if p["status"] == "open"]
    assert open_codes == ["600519"]

    add = _make_signal(isolated_db, action="add", code="600519", entry_high=100.0,
                       created_at=datetime(2026, 1, 5))
    assert service.process_signal(add.id)["disposition"] in {"hold", "added"}


def test_stop_loss_cooldown_blocks_reentry_for_same_stock(isolated_db, service):
    d1 = date(2026, 1, 5)
    d2 = date(2026, 1, 6)
    d3 = date(2026, 1, 7)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    _seed_daily(isolated_db, "600519", d2, 90, 90, 90, 90)
    _seed_daily(isolated_db, "600519", d3, 100, 100, 100, 100)
    account_id = service.get_or_create_account()["account_id"]

    buy = _make_signal(isolated_db, action="buy", entry_high=100.0, stop_loss=95.0,
                       target_price=115.0, created_at=datetime(2026, 1, 5))
    assert service.process_signal(buy.id)["disposition"] == "opened"
    service.run_daily_valuation(account_id, as_of_date=d2)
    assert service.paper_repo.latest_stop_loss_date(account_id, "600519") == d2
    assert service.paper_repo.get_open_position(account_id, "600519") is None

    reentry = _make_signal(isolated_db, action="buy", entry_high=100.0,
                           created_at=datetime(2026, 1, 7, 1, 0))
    result = service.process_signal(reentry.id)
    assert result["disposition"] == "stop_loss_cooldown"
    assert service.paper_repo.get_open_position(account_id, "600519") is None

    # 冷却期关闭后（或过期后）允许再次买入。
    service.stop_loss_cooldown_days = 0
    reentry_after = _make_signal(isolated_db, action="buy", entry_high=100.0,
                                 created_at=datetime(2026, 1, 7, 1, 0))
    assert service.process_signal(reentry_after.id)["disposition"] == "opened"


def test_auto_buy_screening_run_skips_stale_or_fallback_snapshot(isolated_db, service):
    d = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", d, 100, 100, 100, 100)
    account_id = service.get_or_create_account()["account_id"]

    for index, flags in enumerate((
        {"snapshot_stale": True},
        {"snapshot_fallback_used": True},
    )):
        result = service.auto_buy_screening_run(
            {
                "run_id": f"screen-run-stale-{index}",
                "strategy": "capital_heat",
                "market": "cn",
                "candidates": [
                    {"rank": 1, "code": "600519", "name": "贵州茅台", "score": 88, "price": 100.0},
                ],
                **flags,
            },
            top_n=1,
            now=datetime(2026, 1, 5, 17, 0),
        )
        assert result["status"] == "stale_snapshot"
        assert result["processed"] == 0
        assert result["signals_created"] == 0

    assert service.get_trades(account_id)["items"] == []
    rows, total = service.decision_repo.list(page=1, page_size=10)
    assert total == 0
    assert rows == []


def test_auto_buy_screening_run_does_not_create_an_account(isolated_db, service):
    run = {
        "run_id": "screen-run-2",
        "market": "cn",
        "candidates": [{"rank": 1, "code": "600519", "name": "贵州茅台", "score": 88, "price": 100.0}],
    }

    result = service.auto_buy_screening_run(run, top_n=3)

    assert result["status"] == "no_account"
    rows, total = service.decision_repo.list(page=1, page_size=10)
    assert total == 0
    assert rows == []


def test_auto_trade_skips_signals_from_older_sessions(isolated_db, service):
    d_old = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", d_old, 100, 100, 100, 100)
    _make_signal(
        isolated_db, action="buy", entry_high=100.0,
        created_at=datetime(2026, 1, 6, 1, 0),
    )

    result = service.auto_trade_once(
        service.get_or_create_account()["account_id"],
        lookback_days=7,
        now=datetime(2026, 1, 8, 9, 0),
    )

    assert result["stale_skipped"] == 1
    assert result["signals_seen"] == 0
    assert result["processed"] == 0
    assert service.get_positions(service.get_or_create_account()["account_id"]) == []


def test_auto_trade_rejects_archived_account(isolated_db, service):
    account_id = service.get_or_create_account()["account_id"]
    service.paper_repo.update_account(account_id, {"status": "archived"})

    result = service.auto_trade_once(account_id, lookback_days=7)

    assert result["status"] == "account_not_found"


def test_auto_trade_ignores_hold_and_signals_outside_lookback(isolated_db, service):
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    _make_signal(
        isolated_db, action="hold", created_at=datetime(2026, 1, 5, 1, 0),
    )
    _make_signal(
        isolated_db, action="buy", entry_high=100.0,
        created_at=datetime(2025, 12, 1, 1, 0),
    )

    result = service.auto_trade_once(
        service.get_or_create_account()["account_id"],
        lookback_days=2,
        now=datetime(2026, 1, 5, 9, 0),
    )

    assert result["signals_seen"] == 0
    assert result["processed"] == 0


def test_hold_signal_ignored(isolated_db, service):
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    sig = _make_signal(isolated_db, action="hold", created_at=datetime(2026, 1, 5))

    result = service.process_signal(sig.id)
    assert result["disposition"] == "ignored"
    account_id = service.get_or_create_account()["account_id"]
    assert service.get_positions(account_id) == []


def test_buy_without_cash_reports_no_cash_instead_of_ignored(isolated_db, service):
    """现金耗尽时买入被跳过：与 hold/watch 的「无事可做」不是一回事。"""
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    account_id = service.reset_account(initial_capital=50000.0)["account_id"]
    # reset_account 只收正数，所以先把账户建出来再把现金清零。
    service.paper_repo.update_account(account_id, {"cash": 0.0})
    sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))

    result = service.process_signal(sig.id)

    assert result["disposition"] == "no_cash"
    assert service.get_positions(account_id) == []


def test_buy_below_one_lot_reports_lot_too_small(isolated_db, service):
    """有现金但买不起一手：成因是交易单位，不是没钱也不是无需动作。"""
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    # 2 万 × 20% 目标仓位 = 4000 元，按 100 元/股不足 100 股（A 股一手）。
    account_id = service.reset_account(initial_capital=20000.0)["account_id"]
    sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))

    result = service.process_signal(sig.id)

    assert result["disposition"] == "lot_too_small"
    assert service.get_positions(account_id) == []


def test_sell_without_position_reports_no_position(isolated_db, service):
    """没有可减的持仓：信号本身有动作，只是账户里没有对应仓位。"""
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    sig = _make_signal(isolated_db, action="sell", created_at=datetime(2026, 1, 5))

    result = service.process_signal(sig.id)

    assert result["disposition"] == "no_position"


def test_add_below_one_lot_reports_lot_too_small_instead_of_hold(isolated_db, service):
    """加仓取整为 0 以前报 `hold`，等于把「买不动」说成「无需动作」。"""
    d1 = date(2026, 1, 5)
    d2 = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    _seed_daily(isolated_db, "600519", d2, 100, 100, 100, 100)
    account_id = service.reset_account(initial_capital=50000.0)["account_id"]
    open_sig = _make_signal(
        isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5)
    )
    assert service.process_signal(open_sig.id)["disposition"] == "opened"

    # 「加仓但买不起一手」比看起来窄：目标权重闸门在现金闸门之前，`position_weight`
    # 又被夹在 (0, 1]，所以现金为 0 时 `current_value >= target_value` 会先返回 hold。
    # 要走到这里必须 C > 4 × 持仓市值：持仓 1 万、现金 40010 时
    # spend = 0.2 × (40010 - 40000) = 2 元，按 100 元/股不足一手。
    service.paper_repo.update_account(account_id, {"cash": 40010.0})
    add_sig = _make_signal(
        isolated_db, action="add", entry_high=100.0, created_at=datetime(2026, 1, 6)
    )

    result = service.process_signal(add_sig.id)

    assert result["disposition"] == "lot_too_small"


def test_sell_closes_position(isolated_db, service):
    d1 = date(2026, 1, 5)
    d2 = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    _seed_daily(isolated_db, "600519", d2, 105, 105, 105, 105)
    buy_sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))
    sell_sig = _make_signal(isolated_db, action="sell", created_at=datetime(2026, 1, 6))

    service.process_signal(buy_sig.id)
    result = service.process_signal(sell_sig.id)
    assert result["disposition"] == "closed"

    account_id = service.get_or_create_account()["account_id"]
    positions = service.get_positions(account_id)
    assert all(p["status"] == "closed" for p in positions)


def test_sell_without_bar_is_data_unavailable_and_retryable(isolated_db, service):
    d1 = date(2026, 1, 5)
    d2 = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    buy_sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))
    sell_sig = _make_signal(isolated_db, action="sell", created_at=datetime(2026, 1, 6))

    service.process_signal(buy_sig.id)
    account_id = service.get_or_create_account()["account_id"]
    result = service.process_signal(sell_sig.id)

    assert result["status"] == "data_unavailable"
    assert result["disposition"] == "data_unavailable"
    assert service.paper_repo.has_signal_record(account_id, sell_sig.id) is False
    assert service.get_positions(account_id)[0]["status"] == "open"

    # 补齐卖出日 bar 后重试，仍在同一持仓上完成平仓。
    _seed_daily(isolated_db, "600519", d2, 105, 105, 105, 105)
    retried = service.process_signal(sell_sig.id)
    assert retried["disposition"] == "closed"
    assert service.get_positions(account_id)[0]["status"] == "closed"


def test_take_profit_exit(isolated_db, service):
    d1 = date(2026, 1, 5)
    d2 = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    # D2 opens at 116, already above the 115 target: the target level was gone
    # before the session started, so the exit fills at the open, not at 115.
    _seed_daily(isolated_db, "600519", d2, 116, 120, 110, 118)
    buy_sig = _make_signal(isolated_db, action="buy", entry_high=100.0, target_price=115.0,
                           created_at=datetime(2026, 1, 5))

    account_id = service.get_or_create_account()["account_id"]
    service.process_signal(buy_sig.id)

    snapshot = service.run_daily_valuation(account_id, as_of_date=d2)
    assert snapshot["trade_date"] == "2026-01-06"

    trades = service.get_trades(account_id)["items"]
    sell_trades = [t for t in trades if t["side"] == "sell"]
    assert len(sell_trades) == 1
    assert sell_trades[0]["reason"] == "take_profit"
    assert sell_trades[0]["price"] == 116.0

    positions = service.get_positions(account_id)
    assert all(p["status"] == "closed" for p in positions)


def test_gap_down_open_resolves_to_stop_loss_not_ambiguous(isolated_db, service):
    # 止损与止盈当日都被触及，但开盘 90 已在 95 止损之下：止损在开盘即被击穿，
    # 先后可判定，应按止损成交（成交价 = 开盘 90，不是止损价 95）。
    d1 = date(2026, 1, 5)
    d2 = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    _seed_daily(isolated_db, "600519", d2, 90, 120, 90, 95)
    buy_sig = _make_signal(isolated_db, action="buy", entry_high=100.0, stop_loss=95.0,
                           target_price=115.0, created_at=datetime(2026, 1, 5))

    account_id = service.get_or_create_account()["account_id"]
    service.process_signal(buy_sig.id)
    service.run_daily_valuation(account_id, as_of_date=d2)

    trades = service.get_trades(account_id)["items"]
    sell_trades = [t for t in trades if t["side"] == "sell"]
    assert sell_trades[0]["reason"] == "stop_loss"
    assert sell_trades[0]["price"] == 90.0


def test_gap_up_open_resolves_to_take_profit_not_ambiguous(isolated_db, service):
    # 开盘 120 已在 115 止盈之上 -> 止盈在开盘即达成，应先于止损。
    d1 = date(2026, 1, 5)
    d2 = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    _seed_daily(isolated_db, "600519", d2, 120, 120, 90, 95)
    buy_sig = _make_signal(isolated_db, action="buy", entry_high=100.0, stop_loss=95.0,
                           target_price=115.0, created_at=datetime(2026, 1, 5))

    account_id = service.get_or_create_account()["account_id"]
    service.process_signal(buy_sig.id)
    service.run_daily_valuation(account_id, as_of_date=d2)

    trades = service.get_trades(account_id)["items"]
    sell_trades = [t for t in trades if t["side"] == "sell"]
    assert sell_trades[0]["reason"] == "take_profit"
    assert sell_trades[0]["price"] == 120.0


def test_stop_loss_precedence_when_the_open_is_between_both_levels(isolated_db, service):
    # 开盘 105 夹在止损 95 与止盈 115 之间：日内先碰哪一边无法从 OHLC 判定，
    # 残留的模糊情形按止损优先（保守），成交价取止损价 95（开盘未跳空越过止损）。
    d1 = date(2026, 1, 5)
    d2 = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    _seed_daily(isolated_db, "600519", d2, 105, 120, 90, 100)
    buy_sig = _make_signal(isolated_db, action="buy", entry_high=100.0, stop_loss=95.0,
                           target_price=115.0, created_at=datetime(2026, 1, 5))

    account_id = service.get_or_create_account()["account_id"]
    service.process_signal(buy_sig.id)
    service.run_daily_valuation(account_id, as_of_date=d2)

    trades = service.get_trades(account_id)["items"]
    sell_trades = [t for t in trades if t["side"] == "sell"]
    assert sell_trades[0]["reason"] == "ambiguous_stop_loss"
    assert sell_trades[0]["price"] == 95.0


def test_daily_valuation_idempotent(isolated_db, service):
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))
    account_id = service.get_or_create_account()["account_id"]
    service.process_signal(sig.id)

    s1 = service.run_daily_valuation(account_id, as_of_date=d1)
    s2 = service.run_daily_valuation(account_id, as_of_date=d1)  # idempotent
    assert s1["net_value"] == s2["net_value"]
    curve = service.get_equity_curve(account_id)
    assert len([p for p in curve if p["trade_date"] == "2026-01-05"]) == 1


def test_backfill_replays_signals(isolated_db, service):
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    buy_sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))
    account_id = service.get_or_create_account()["account_id"]

    result = service.backfill_history(account_id, from_date=date(2026, 1, 1), to_date=date(2026, 1, 31))
    assert result["signals_replayed"] == 1

    positions = service.get_positions(account_id)
    open_pos = next(p for p in positions if p["status"] == "open")
    assert open_pos["quantity"] == 2000
    assert service.get_equity_curve(account_id)  # curve non-empty


def test_concurrent_cash_update_survives_backfill(isolated_db, service):
    """回填等待锁期间写入的现金不能被回填操作覆盖。"""
    from contextlib import contextmanager

    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))
    account_id = service.get_or_create_account()["account_id"]

    original_lock = service._account_write_lock
    updated = False

    @contextmanager
    def racing_lock(account_id_arg):
        nonlocal updated
        with original_lock(account_id_arg):
            if not updated:
                updated = True
                service.paper_repo.update_account(account_id, {"cash": 500000.0})
            yield

    service._account_write_lock = racing_lock
    result = service.backfill_history(account_id, from_date=date(2026, 1, 1), to_date=date(2026, 1, 31))

    assert result["signals_replayed"] == 1
    trade = next(t for t in service.get_trades(account_id)["items"] if t["side"] == "buy")
    # 新现金 50 万 → 目标仓位 10 万（20%），而不是旧内存 100 万的 20 万。
    assert trade["amount"] == pytest.approx(100000.0)
    assert service.get_snapshot(account_id)["cash"] == pytest.approx(500000.0 - trade["amount"] - trade["fee"])


def test_backfill_paginates_past_repo_cap(isolated_db, service):
    # The repo's list() caps page_size at 100; backfill must replay every signal
    # in the range, not silently drop the tail.
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    for _ in range(150):
        _make_signal(isolated_db, action="hold", created_at=datetime(2026, 1, 5))
    account_id = service.get_or_create_account()["account_id"]

    result = service.backfill_history(account_id, from_date=date(2026, 1, 1), to_date=date(2026, 1, 31))
    assert result["signals_replayed"] == 150


def test_add_capped_by_target_weight_and_cash(isolated_db, service):
    # Repeated buy/add signals must not push a single position past its target
    # weight nor spend more than the cash on hand.
    d1 = date(2026, 1, 5)
    d2 = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    _seed_daily(isolated_db, "600519", d2, 100, 100, 100, 100)
    buy_sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))
    account_id = service.get_or_create_account()["account_id"]
    service.process_signal(buy_sig.id)  # opens at ~20% of net value

    # Many more buy signals on the same name: the position is already at target, so
    # further adds are "hold" and cash stays put.
    for _ in range(20):
        add_sig = _make_signal(isolated_db, action="add", entry_high=100.0, created_at=datetime(2026, 1, 6))
        service.process_signal(add_sig.id)

    positions = service.get_positions(account_id)
    open_pos = next(p for p in positions if p["status"] == "open")
    # 2000 shares @ 100 = 200,000 == target (20% of 1,000,000); no further buys.
    assert open_pos["quantity"] == 2000
    # 现金 = 100 万 - 20 万成交额 - 52 费用（佣金 50 + 过户费 2）。
    assert service.get_snapshot(account_id)["cash"] == 1000000.0 - 200000.0 - 52.0


def test_add_updates_stop_and_target(isolated_db, service):
    # A buy/add signal can carry a revised stop-loss / take-profit; an add must
    # update those lines on the open position instead of leaving them pinned to open.
    d1 = date(2026, 1, 5)
    d2 = date(2026, 1, 6)
    _seed_daily(isolated_db, "AAPL", d1, 100, 100, 100, 100)
    _seed_daily(isolated_db, "AAPL", d2, 97, 97, 97, 97)
    buy_sig = _make_signal(isolated_db, action="buy", code="AAPL", market="us",
                           entry_high=100.0, stop_loss=95.0, target_price=115.0,
                           created_at=datetime(2026, 1, 5))
    add_sig = _make_signal(isolated_db, action="add", code="AAPL", market="us",
                           entry_high=97.0, stop_loss=90.0, target_price=110.0,
                           created_at=datetime(2026, 1, 6))
    account_id = service.get_or_create_account()["account_id"]

    service.process_signal(buy_sig.id)
    # Re-price the position at d2 (97) so its market value drops below the 20%
    # target; otherwise the position sits exactly at target and the add is capped.
    service.run_daily_valuation(account_id, as_of_date=d2)
    result = service.process_signal(add_sig.id)
    assert result["disposition"] == "added"

    positions = service.get_positions(account_id)
    open_pos = next(p for p in positions if p["status"] == "open")
    assert open_pos["quantity"] > 2000
    assert open_pos["stop_loss"] == 90.0
    assert open_pos["target_price"] == 110.0


def test_no_same_day_stop_out_on_entry(isolated_db, service):
    # Entry uses the day's high; the same day's low may dip below the stop-loss
    # without the position actually being stopped out. Exits only apply from the
    # day after entry.
    d1 = date(2026, 1, 5)
    d2 = date(2026, 1, 6)
    # D1: high 100 (entry), low 90 < stop 95 -> must NOT exit on the entry day.
    _seed_daily(isolated_db, "600519", d1, 100, 100, 90, 95)
    _seed_daily(isolated_db, "600519", d2, 90, 90, 90, 90)  # D2 breaches stop.
    buy_sig = _make_signal(isolated_db, action="buy", entry_high=100.0, stop_loss=95.0,
                           created_at=datetime(2026, 1, 5))
    account_id = service.get_or_create_account()["account_id"]

    service.process_signal(buy_sig.id)  # opens on D1; no same-day exit
    trades_after_open = service.get_trades(account_id)["items"]
    assert all(t["side"] == "buy" for t in trades_after_open)

    service.run_daily_valuation(account_id, as_of_date=d2)
    trades = service.get_trades(account_id)["items"]
    sell_trades = [t for t in trades if t["side"] == "sell"]
    assert sell_trades and sell_trades[0]["reason"] == "stop_loss"


def test_custom_position_weight(isolated_db):
    # A custom position weight must resize the opened position proportionally.
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))
    service = PaperService(isolated_db, position_weight=0.5)

    service.process_signal(sig.id)
    account_id = service.get_or_create_account()["account_id"]
    positions = service.get_positions(account_id)
    open_pos = next(p for p in positions if p["status"] == "open")
    # 50% of 1,000,000 / 100 = 5,000 shares (vs 2,000 at the default 20%).
    assert open_pos["quantity"] == 5000


def test_hk_lot_rounding(isolated_db, service):
    # HK trades in board lots too (approximated as 100), not plain integer shares.
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "00700", d1, 100, 100, 100, 100)
    sig = _make_signal(isolated_db, action="buy", code="00700", market="hk",
                       entry_high=100.0, created_at=datetime(2026, 1, 5))
    account_id = service.get_or_create_account()["account_id"]

    service.process_signal(sig.id)
    positions = service.get_positions(account_id)
    open_pos = next(p for p in positions if p["status"] == "open")
    assert open_pos["quantity"] == 2000  # 20% of 1e6 / 100, rounded to 100-lot
    assert open_pos["quantity"] % 100 == 0


def test_hold_signal_does_not_snapshot(isolated_db, service):
    # Dispositions that don't touch positions (hold/ignored) must not write a
    # redundant daily snapshot / pollute the equity curve.
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    sig = _make_signal(isolated_db, action="hold", created_at=datetime(2026, 1, 5))
    account_id = service.get_or_create_account()["account_id"]

    service.process_signal(sig.id)
    assert service.get_equity_curve(account_id) == []


def test_buy_without_price_is_data_unavailable_and_retryable(isolated_db, service):
    # A buy with no entry price and no price bar is data-unavailable, NOT consumed,
    # so a later run (e.g. after the data source recovers) can still fill it
    # instead of permanently dropping the signal.
    sig = _make_signal(isolated_db, action="buy", entry_high=None, created_at=datetime(2026, 1, 5))
    account_id = service.get_or_create_account()["account_id"]

    result = service.process_signal(sig.id)
    assert result["status"] == "data_unavailable"
    assert result["disposition"] == "data_unavailable"

    # Not consumed: positions untouched and no signal record written.
    assert service.get_positions(account_id) == []
    assert service.get_signals(account_id)["total"] == 0

    # Once the price is available, a later run (fresh service instance, as the
    # background valuation task recreates it) can still consume the same signal.
    _seed_daily(isolated_db, "600519", date(2026, 1, 5), 100, 100, 100, 100)
    result2 = PaperService(isolated_db).process_signal(sig.id)
    assert result2["disposition"] == "opened"


def test_resolve_valuation_date_no_positions_uses_cn_trading_calendar(isolated_db, service):
    # 空仓账户没有持仓市场可参考，应按 A 股交易日历取最近已收盘交易日；
    # 直接返回自然日会让周末/节假日也写净值快照。
    from src.core.trading_calendar import get_effective_trading_date

    account_id = service.get_or_create_account()["account_id"]
    account = service.paper_repo.get_account(account_id)
    assert service.resolve_valuation_date(account) == get_effective_trading_date("cn")


def test_resolve_valuation_date_waits_for_every_held_market(isolated_db, service):
    """快照日期必须等最慢的市场收盘，不能只看第一只持仓。"""
    account_id = service.get_or_create_account()["account_id"]
    for code, market in (("600519", "cn"), ("AAPL", "us")):
        service.paper_repo.upsert_position(
            account_id,
            code,
            {
                "market": market,
                "quantity": 100,
                "current_price": 100.0,
                "market_value": 10000.0,
                "entry_date": date(2026, 1, 5),
                "status": "open",
            },
        )
    account = service.paper_repo.get_account(account_id)
    expected = {"cn": date(2026, 1, 8), "us": date(2026, 1, 7)}
    with mock.patch.object(ps, "get_effective_trading_date", side_effect=lambda market: expected[market]):
        assert service.resolve_valuation_date(account) == date(2026, 1, 7)


def test_valuation_prices_each_market_at_its_latest_completed_session(isolated_db, service):
    """A股收盘、美股仍在盘中时，美股按上一已收盘交易日计价，而不是等 as_of 的 bar。"""
    d1 = date(2026, 1, 5)
    d2 = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", d2, 110, 110, 110, 110)
    _seed_daily(isolated_db, "AAPL", d1, 200, 200, 200, 200)
    account_id = service.get_or_create_account()["account_id"]
    for code, market in (("600519", "cn"), ("AAPL", "us")):
        service.paper_repo.upsert_position(
            account_id,
            code,
            {
                "market": market,
                "quantity": 10,
                "current_price": 1.0,
                "market_value": 10.0,
                "entry_date": d1,
                "status": "open",
            },
        )

    with mock.patch.object(
        ps,
        "get_effective_trading_date",
        side_effect=lambda market, current_time=None: {"cn": d2, "us": d1}[market],
    ):
        result = service.run_daily_valuation(account_id, as_of_date=d2)

    assert result["status"] == "ok"
    us = service.paper_repo.get_open_position(account_id, "AAPL")
    assert us.market_value == 2000.0
    cn = service.paper_repo.get_open_position(account_id, "600519")
    assert cn.market_value == 1100.0


def test_valuation_without_bar_does_not_write_stale_snapshot(isolated_db, service):
    """缺 bar 的持仓不能用上一次的 market_value 顶替并落成当天快照。"""
    d = date(2026, 1, 6)
    account_id = service.get_or_create_account()["account_id"]
    service.paper_repo.upsert_position(
        account_id,
        "600519",
        {
            "market": "cn",
            "quantity": 100,
            "current_price": 100.0,
            "market_value": 10000.0,
            "entry_date": date(2026, 1, 5),
            "status": "open",
        },
    )

    result = service.run_daily_valuation(account_id, as_of_date=d)

    assert result["status"] == "data_unavailable"
    assert result["snapshot_written"] is False
    assert result["missing_symbols"] == ["600519"]
    assert service.paper_repo.has_snapshot(account_id, d) is False
    position = service.paper_repo.get_open_position(account_id, "600519")
    assert position.market_value == 10000.0


def test_process_signal_reports_busy_when_another_process_holds_account_lock(isolated_db, service):
    """另一个进程持有账户锁时，信号不能被并发消费。"""
    from src.services.runtime_scheduler import CrossProcessAnalysisLock

    sig = _make_signal(isolated_db, action="buy", created_at=datetime(2026, 1, 5))
    account_id = service.get_or_create_account()["account_id"]
    lock_path = service._account_lock_path(account_id)
    assert lock_path is not None
    holder = CrossProcessAnalysisLock(lock_path)
    assert holder.acquire()
    try:
        with mock.patch.object(ps, "_PAPER_CROSS_PROCESS_LOCK_TIMEOUT_SECONDS", 0.05):
            result = service.process_signal(sig.id)
    finally:
        holder.release()

    assert result["status"] == "busy"
    assert service.get_signals(account_id)["total"] == 0


def test_concurrent_cash_update_survives_signal_consumption(isolated_db, service):
    """等待账户锁期间写入的现金不能被信号消费的旧内存快照覆盖。"""
    from contextlib import contextmanager

    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))
    account_id = service.get_or_create_account()["account_id"]

    original_lock = service._account_write_lock
    updated = False

    @contextmanager
    def racing_lock(account_id_arg):
        nonlocal updated
        with original_lock(account_id_arg):
            # 模拟另一个已拿到锁的写入（例如当天止损卖出回款）在我们等待后提交。
            if not updated:
                updated = True
                service.paper_repo.update_account(account_id, {"cash": 1234567.0})
            yield

    service._account_write_lock = racing_lock
    result = service.process_signal(sig.id)

    assert result["disposition"] == "opened"
    trade = next(t for t in service.get_trades(account_id)["items"] if t["side"] == "buy")
    expected_cash = 1234567.0 - trade["amount"] - trade["fee"]
    assert service.get_snapshot(account_id)["cash"] == pytest.approx(expected_cash)


def test_concurrent_cash_update_survives_daily_valuation(isolated_db, service):
    """估值等待锁期间写入的现金不能被止损回款和当日快照用旧余额覆盖。"""
    from contextlib import contextmanager

    d1 = date(2026, 1, 5)
    d2 = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    _seed_daily(isolated_db, "600519", d2, 90, 90, 90, 90)
    buy_sig = _make_signal(
        isolated_db, action="buy", entry_high=100.0,
        stop_loss=95.0, target_price=115.0, created_at=datetime(2026, 1, 5),
    )
    account_id = service.get_or_create_account()["account_id"]
    assert service.process_signal(buy_sig.id)["disposition"] == "opened"

    original_lock = service._account_write_lock
    updated = False

    @contextmanager
    def racing_lock(account_id_arg):
        nonlocal updated
        with original_lock(account_id_arg):
            if not updated:
                updated = True
                service.paper_repo.update_account(account_id, {"cash": 50000.0})
            yield

    service._account_write_lock = racing_lock
    snapshot = service.run_daily_valuation(account_id, as_of_date=d2)

    sell = next(t for t in service.get_trades(account_id)["items"] if t["side"] == "sell")
    expected_cash = 50000.0 + sell["amount"] - sell["fee"]
    assert snapshot["cash"] == pytest.approx(expected_cash)
    assert service.get_snapshot(account_id)["cash"] == pytest.approx(expected_cash)


def test_bar_cache_reloads_when_the_latest_session_bar_lands_later(isolated_db, service):
    """缓存窗口的上界必须是 bars 里真实存在的最大日期，而不是查询时用的今天。

    `_load_bars` 用 `end = date.today()` 查询并把 `(start, today, bars)` 写进
    模块级缓存，命中判据却是纯日历的 `start <= as_of <= cached_end`。于是「盘中
    先读了一次（当天 bar 还没入库）」会把窗口记成「已覆盖当天」，此后同一进程内
    每次请求当天 bar 都命中缓存拿到 None：当天估值按上一交易日市值落库且不再重算，
    当天的止损/止盈不判定，按提示做的历史回填也补不上这笔成交。
    """
    today = date.today()
    yesterday = today - timedelta(days=1)
    _seed_daily(isolated_db, "600519", yesterday, 100, 100, 100, 100)

    # 盘中第一次读到：只有昨天为止的 bar
    assert service._bar_for("600519", yesterday)["close"] == 100.0

    # 收盘后当天 bar 落库
    _seed_daily(isolated_db, "600519", today, 200, 200, 200, 200)

    # 同一进程内再请求当天：必须重新加载而不是被缓存当成「没有当天 bar」
    bar = service._bar_for("600519", today)
    assert bar is not None, "当天 bar 已入库，缓存不得再返回 None"
    assert bar["close"] == 200.0


def test_missing_local_bars_are_fetched_and_persisted_before_filling(isolated_db, service, monkeypatch):
    """本地没有日线时先补数再成交，而不是永远 data_unavailable。

    场景来自真实问题：选股产出的 buy 信号对应的股票只被「选股」扫过、从没跑过
    分析，`stock_daily` 里一条日线都没有；而模拟盘只按本地日线定价，于是每次
    自动交易都返回 data_unavailable，账户永远空仓。
    """
    monkeypatch.setenv("PAPER_BAR_FILL_ENABLED", "true")
    # 用例用固定历史交易日保证与运行日期无关；补数年龄上限放到足够大。
    monkeypatch.setattr(ps, "_BAR_FILL_MAX_AGE_DAYS", 365 * 5)
    d1 = date(2026, 1, 5)
    sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))
    calls = []

    class _FakeManager:
        def get_daily_data(self, **kwargs):
            calls.append(kwargs)
            df = pd.DataFrame([{
                "date": d1,
                "open": 100, "high": 100, "low": 100, "close": 100,
                "volume": 0, "amount": 0.0, "pct_chg": 0.0,
                "ma5": 100, "ma10": 100, "ma20": 100, "volume_ratio": 1.0,
            }])
            return df, "FakeSource"

    monkeypatch.setattr("data_provider.base.DataFetcherManager", _FakeManager)

    result = service.process_signal(sig.id)

    assert result["disposition"] == "opened"
    assert calls and calls[0]["stock_code"] == "600519"
    # 补到的日线必须落库：否则下一次请求（或下一个进程）又要重新出网。
    assert isolated_db.get_data_range("600519", d1, d1), "补全日线必须写入 stock_daily"


def test_slow_bar_fill_times_out_and_stays_retryable(isolated_db, service, monkeypatch):
    """补数超时时不写库、不落已消费，信号保持 data_unavailable 等下一轮重试。

    回归场景：数据源链会退到很慢的兜底（实测 YfinanceFetcher 单次挂过 322s），
    而补数发生在「自动交易」这种同步请求里，不能无限等。
    """
    monkeypatch.setenv("PAPER_BAR_FILL_ENABLED", "true")
    monkeypatch.setattr(ps, "_BAR_FILL_MAX_AGE_DAYS", 365 * 5)
    monkeypatch.setattr(ps, "_BAR_FILL_TIMEOUT_SECONDS", 0.2)
    d1 = date(2026, 1, 5)
    sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))
    entered = []

    class _SlowManager:
        def get_daily_data(self, **kwargs):
            entered.append(kwargs)
            time.sleep(1.0)
            return pd.DataFrame([{
                "date": d1,
                "open": 100, "high": 100, "low": 100, "close": 100,
                "volume": 0, "amount": 0.0, "pct_chg": 0.0,
                "ma5": 100, "ma10": 100, "ma20": 100, "volume_ratio": 1.0,
            }]), "SlowSource"

    monkeypatch.setattr("data_provider.base.DataFetcherManager", _SlowManager)

    started_at = time.monotonic()
    result = service.process_signal(sig.id)
    elapsed = time.monotonic() - started_at

    assert entered, "应先真的去取数，不能是取数前的路径"
    assert result["status"] == "data_unavailable"
    assert 0.2 <= elapsed < 0.9, f"应在上限附近返回，实际 {elapsed:.2f}s"
    assert isolated_db.get_data_range("600519", d1, d1) == []


def test_auto_trade_defers_signals_after_the_pass_budget(isolated_db, service, monkeypatch):
    """整轮预算用完后的信号不消费、记 deferred，避免同步请求超过前端超时。"""
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    _seed_daily(isolated_db, "000001", d1, 10, 10, 10, 10)
    first = _make_signal(
        isolated_db, action="buy", code="600519", entry_high=100.0,
        created_at=datetime(2026, 1, 5, 1, 0), score=90,
    )
    second = _make_signal(
        isolated_db, action="buy", code="000001", entry_high=10.0,
        stop_loss=9.0, target_price=12.0,
        created_at=datetime(2026, 1, 5, 1, 0), score=80,
    )
    monkeypatch.setattr(ps, "_AUTO_TRADE_BUDGET_SECONDS", 0.05)
    original = service.process_signal

    def slow(signal_id: int, account_id=None):
        time.sleep(0.1)
        return original(signal_id, account_id=account_id)

    monkeypatch.setattr(service, "process_signal", slow)

    result = service.auto_trade_once(
        service.get_or_create_account()["account_id"],
        lookback_days=7,
        now=datetime(2026, 1, 5, 9, 0),
    )

    assert result["processed"] == 1
    assert result["deferred"] == 1
    assert [item["signal_id"] for item in result["results"]] == [first.id, second.id]
    assert result["results"][1]["status"] == "deferred"
    assert result["results"][1]["reason"] == "budget_exhausted"
    # 顺延的信号不能被记成已消费，下一轮必须还能处理。
    assert service.paper_repo.get_signal_record(result["account_id"], second.id) is None


def test_auto_trade_budget_clamps_the_bar_fill_wait(isolated_db, service, monkeypatch):
    """单次补数等待不得超过整轮剩余预算，否则预算保护形同虚设。"""
    monkeypatch.setenv("PAPER_BAR_FILL_ENABLED", "true")
    monkeypatch.setattr(ps, "_BAR_FILL_MAX_AGE_DAYS", 365 * 5)
    monkeypatch.setattr(ps, "_BAR_FILL_TIMEOUT_SECONDS", 5.0)
    monkeypatch.setattr(ps, "_AUTO_TRADE_BUDGET_SECONDS", 0.25)
    d1 = date(2026, 1, 5)
    _make_signal(
        isolated_db, action="buy", entry_high=100.0,
        created_at=datetime(2026, 1, 5), score=90,
    )
    entered = []

    class _SlowManager:
        def get_daily_data(self, **kwargs):
            entered.append(kwargs)
            time.sleep(1.0)
            return pd.DataFrame([{
                "date": d1,
                "open": 100, "high": 100, "low": 100, "close": 100,
                "volume": 0, "amount": 0.0, "pct_chg": 0.0,
                "ma5": 100, "ma10": 100, "ma20": 100, "volume_ratio": 1.0,
            }]), "SlowSource"

    monkeypatch.setattr("data_provider.base.DataFetcherManager", _SlowManager)

    started_at = time.monotonic()
    result = service.auto_trade_once(
        service.get_or_create_account()["account_id"],
        lookback_days=7,
        now=datetime(2026, 1, 5, 9, 0),
    )
    elapsed = time.monotonic() - started_at

    assert entered, "应真的发起补数，而不是走取数前的路径"
    assert elapsed < 0.8, f"补数应被预算压到 0.25s 附近，实际 {elapsed:.2f}s"
    assert result["processed"] == 0
    assert result["unavailable"] == 1
    assert result["results"][0]["reason"] == "fill_timeout"
    assert isolated_db.get_data_range("600519", d1, d1) == []


def test_missing_local_bars_stay_unavailable_when_fill_disabled(isolated_db, service, monkeypatch):
    """PAPER_BAR_FILL_ENABLED=false 时不补数，行为回退到纯本地定价。"""
    monkeypatch.setenv("PAPER_BAR_FILL_ENABLED", "false")
    d1 = date(2026, 1, 5)
    sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))

    class _FakeManager:
        def get_daily_data(self, **kwargs):  # pragma: no cover - 不该被调用
            raise AssertionError("PAPER_BAR_FILL_ENABLED=false 时不得出网补日线")

    monkeypatch.setattr("data_provider.base.DataFetcherManager", _FakeManager)

    result = service.process_signal(sig.id)

    assert result["status"] == "data_unavailable"
    assert isolated_db.get_data_range("600519", d1, d1) == []


def test_latest_snapshot_date_after_valuation(isolated_db, service):
    d1 = date(2026, 1, 5)
    d2 = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    _seed_daily(isolated_db, "600519", d2, 100, 100, 100, 100)
    sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))
    account_id = service.get_or_create_account()["account_id"]
    service.process_signal(sig.id)

    # The entry-day signal records a snapshot for its trade date (d1).
    assert service.latest_snapshot_date(account_id) == d1

    service.run_daily_valuation(account_id, as_of_date=d2)
    assert service.latest_snapshot_date(account_id) == d2


def test_post_close_signal_fills_on_the_next_session(isolated_db, service):
    # A signal produced after the market close (here on a Saturday) has no bar of
    # its own. It must roll to the next session instead of booking a fill on a
    # day the market was shut — the previous behaviour priced it with the plan's
    # limit on the timestamp date, which no bar could ever justify.
    session = date(2026, 8, 10)  # Monday after the 2026-08-08 (Saturday) signal
    _seed_daily(isolated_db, "600519", session, 105.0, 110.0, 98.0, 108.0)
    sig = _make_signal(isolated_db, action="buy", entry_high=100.0,
                       created_at=datetime(2026, 8, 8, 8, 40, 1))  # 16:40 Beijing
    account_id = service.get_or_create_account()["account_id"]

    result = service.process_signal(sig.id)
    assert result["disposition"] == "opened"

    # The limit 100 was reached (low 98), so the fill is the open/limit minimum,
    # and both the trade and the position land on the session, not the Saturday.
    trades = service.get_trades(account_id)["items"]
    assert trades[0]["trade_date"] == "2026-08-10"
    assert trades[0]["price"] == 100.0
    open_pos = next(p for p in service.get_positions(account_id) if p["status"] == "open")
    assert open_pos["entry_date"] == "2026-08-10"


def test_after_close_market_order_fills_at_next_session_open(isolated_db, service):
    """盘后信号在下一交易日按开盘价成交，不再等到下一交易日收盘。

    This is the entry-drift fix: a screening signal produced after the close used
    to fill at the next session's close, one full session after the order could
    have been worked, while its stop/target still referenced the signal close.
    """
    session = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", session, 90.0, 95.0, 88.0, 92.0)
    sig = _make_signal(
        isolated_db,
        action="buy",
        entry_high=None,
        stop_loss=80.0,
        target_price=120.0,
        created_at=datetime(2026, 1, 5, 8, 0),  # 16:00 Beijing, after the close
    )
    account_id = service.get_or_create_account()["account_id"]

    result = service.process_signal(sig.id)

    assert result["disposition"] == "opened"
    trade = service.get_trades(account_id)["items"][0]
    assert trade["trade_date"] == "2026-01-06"
    assert trade["price"] == 90.0, "next session open, not its close (92)"


def test_intraday_market_order_still_fills_at_the_session_close(isolated_db, service):
    """盘中信号仍按当日收盘成交：开盘早于信号，不能按开盘价成交。"""
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 90.0, 110.0, 89.0, 100.0)
    sig = _make_signal(
        isolated_db,
        action="buy",
        entry_high=None,
        stop_loss=80.0,
        target_price=120.0,
        created_at=datetime(2026, 1, 5, 2, 0),  # 10:00 Beijing, intraday
    )
    account_id = service.get_or_create_account()["account_id"]

    assert service.process_signal(sig.id)["disposition"] == "opened"
    assert service.get_trades(account_id)["items"][0]["price"] == 100.0


def test_buy_is_rejected_when_the_fill_is_inside_the_planned_stop(isolated_db, service):
    """成交价已贴近/跌破计划止损：计划失效，不买入，信号已消费。"""
    session = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", session, 90.5, 91.0, 90.0, 90.5)
    sig = _make_signal(
        isolated_db,
        action="buy",
        entry_high=None,
        stop_loss=90.0,
        target_price=120.0,
        created_at=datetime(2026, 1, 5, 8, 0),  # after close -> 2026-01-06 open
    )
    account_id = service.get_or_create_account()["account_id"]

    result = service.process_signal(sig.id)

    assert result["status"] == "processed"
    assert result["disposition"] == "plan_invalidated"
    assert service.get_positions(account_id) == []
    assert service.get_signals(account_id)["total"] == 1


def test_buy_is_rejected_when_the_fill_gaps_below_the_stop(isolated_db, service):
    session = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", session, 89.0, 90.0, 88.0, 89.5)
    sig = _make_signal(
        isolated_db,
        action="buy",
        entry_high=None,
        stop_loss=90.0,
        target_price=120.0,
        created_at=datetime(2026, 1, 5, 8, 0),
    )
    account_id = service.get_or_create_account()["account_id"]

    assert service.process_signal(sig.id)["disposition"] == "plan_invalidated"
    assert service.get_positions(account_id) == []


def test_screening_signal_reanchors_exit_levels_to_the_fill(isolated_db, service):
    """带计划百分比的信号按实际成交价重算止损/止盈，避免计划距离失真。"""
    session = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", session, 105.0, 108.0, 102.0, 106.0)
    sig = _make_signal(
        isolated_db,
        action="buy",
        entry_high=None,
        stop_loss=95.0,  # 5% below the signal price (100)
        target_price=110.0,  # 10% above it
        created_at=datetime(2026, 1, 5, 8, 0),
        metadata_json=json.dumps({"stop_loss_pct": 0.05, "take_profit_pct": 0.10}),
    )
    account_id = service.get_or_create_account()["account_id"]

    assert service.process_signal(sig.id)["disposition"] == "opened"
    position = service.get_positions(account_id)[0]
    assert position["stop_loss"] == 99.75  # 105 * 0.95
    assert position["target_price"] == 115.5  # 105 * 1.10


def test_legacy_screening_signal_without_pct_metadata_still_reanchors_to_fill(isolated_db, service):
    """percentage 字段上线前的选股信号仍按成交价重算默认 5%/10% 风控线。"""
    session = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", session, 105.0, 108.0, 102.0, 106.0)
    sig = _make_signal(
        isolated_db,
        action="buy",
        entry_high=None,
        stop_loss=95.0,  # 5% below screening_price 100
        target_price=110.0,  # 10% above it
        created_at=datetime(2026, 1, 5, 8, 0),
        metadata_json=json.dumps({
            "screening_price": 100.0,
            "screening_run_id": "legacy-run",
        }),
    )
    account_id = service.get_or_create_account()["account_id"]

    assert service.process_signal(sig.id)["disposition"] == "opened"
    position = service.get_positions(account_id)[0]
    assert position["stop_loss"] == 99.75  # 105 * 0.95
    assert position["target_price"] == 115.5  # 105 * 1.10


def test_entry_fills_at_open_when_the_market_opens_below_the_limit(isolated_db, service):
    # The order fills at the session open when the market is already better than
    # the planned limit, instead of handing back the limit price.
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 96.0, 99.0, 95.0, 98.0)
    sig = _make_signal(isolated_db, action="buy", entry_high=100.0,
                       created_at=datetime(2026, 1, 5))
    account_id = service.get_or_create_account()["account_id"]

    service.process_signal(sig.id)

    trades = service.get_trades(account_id)["items"]
    assert trades[0]["price"] == 96.0


def test_entry_does_not_fill_when_the_session_never_reached_the_limit(isolated_db, service):
    # The session low (104) never traded down to the 100 limit: no fill. The
    # signal is consumed as `no_fill` rather than silently opening at a price the
    # market never offered.
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 105.0, 110.0, 104.0, 108.0)
    sig = _make_signal(isolated_db, action="buy", entry_high=100.0,
                       created_at=datetime(2026, 1, 5))
    account_id = service.get_or_create_account()["account_id"]

    result = service.process_signal(sig.id)
    assert result["disposition"] == "no_fill"

    assert service.get_positions(account_id) == []
    assert service.get_trades(account_id)["items"] == []
    # A no-fill is a real outcome, not a data gap: the signal stays consumed so a
    # stale plan does not re-fire on a later run.
    assert service.get_signals(account_id)["total"] == 1
    assert service.get_equity_curve(account_id) == []
    assert PaperService(isolated_db).process_signal(sig.id)["status"] == "skipped"


def test_take_profit_inside_the_session_range_still_fills_at_target(isolated_db, service):
    # A gap-aware exit must not leak into the ordinary case: when the session
    # opens below the target and merely trades up through it, the fill is the
    # target price itself.
    d1 = date(2026, 1, 5)
    d2 = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    _seed_daily(isolated_db, "600519", d2, 105.0, 120.0, 104.0, 118.0)
    buy_sig = _make_signal(isolated_db, action="buy", entry_high=100.0, target_price=115.0,
                           created_at=datetime(2026, 1, 5))
    account_id = service.get_or_create_account()["account_id"]

    service.process_signal(buy_sig.id)
    service.run_daily_valuation(account_id, as_of_date=d2)

    sell_trades = [t for t in service.get_trades(account_id)["items"] if t["side"] == "sell"]
    assert sell_trades[0]["reason"] == "take_profit"
    assert sell_trades[0]["price"] == 115.0


def test_snapshot_on_an_exit_day_does_not_double_count_the_closed_position(isolated_db, service):
    # An exit credits cash AND removes the position in the same pass. The
    # snapshot used to sum the position records read *before* that pass, so it
    # counted the proceeds and the dead position both, inflating net value.
    d1 = date(2026, 1, 5)
    d2 = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    _seed_daily(isolated_db, "600519", d2, 116, 120, 110, 118)
    buy_sig = _make_signal(isolated_db, action="buy", entry_high=100.0, target_price=115.0,
                           created_at=datetime(2026, 1, 5))
    account_id = service.get_or_create_account()["account_id"]

    service.process_signal(buy_sig.id)  # 2000 shares @ 100 -> 200,000 成交 + 52 费用
    snapshot = service.run_daily_valuation(account_id, as_of_date=d2)

    # 卖出 2000 @ 116 = 232,000：佣金 58 + 印花税 116（卖出单边 0.05%）+ 过户费 2.32 = 176.32。
    sell_fee = 232000.0 * 0.00025 + 232000.0 * 0.0005 + 232000.0 * 0.00001
    assert snapshot["market_value"] == 0.0
    assert snapshot["cash"] == pytest.approx(1000000.0 - 200052.0 + 232000.0 - sell_fee)
    assert snapshot["net_value"] == snapshot["cash"]


def test_sell_charges_stamp_duty_and_buy_does_not(isolated_db, service):
    # A股印花税只在卖出单边收取；买入只付佣金+过户费。若两侧都按同一费率收，
    # 或者两侧都不收，下面成交流水里的费用就对不上。
    d1 = date(2026, 1, 5)
    d2 = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    _seed_daily(isolated_db, "600519", d2, 116, 120, 110, 118)
    buy_sig = _make_signal(isolated_db, action="buy", entry_high=100.0, target_price=115.0,
                           created_at=datetime(2026, 1, 5))
    account_id = service.get_or_create_account()["account_id"]

    service.process_signal(buy_sig.id)
    service.run_daily_valuation(account_id, as_of_date=d2)

    trades = service.get_trades(account_id)["items"]
    buy, sell = trades[1], trades[0]  # 最新的在前
    assert buy["side"] == "buy"
    assert buy["fee"] == pytest.approx(200000.0 * 0.00025 + 200000.0 * 0.00001)
    assert sell["side"] == "sell"
    assert sell["fee"] == pytest.approx(
        232000.0 * 0.00025 + 232000.0 * 0.0005 + 232000.0 * 0.00001
    )
    assert sell["fee"] > buy["fee"]


def test_commission_floor_applies_to_a_small_order(isolated_db, service):
    # 小单佣金按万2.5 只有 2.5 元，低于单笔最低 5 元，应按 5 元收。
    service.position_weight = 0.01  # 目标 1 万 -> 100 股 @ 100
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))

    service.process_signal(sig.id)

    trade = service.get_trades(service.get_or_create_account()["account_id"])["items"][0]
    assert trade["amount"] == 10000.0
    assert trade["fee"] == pytest.approx(5.0 + 10000.0 * 0.00001)


def test_fees_can_be_disabled(isolated_db):
    service = _service_with_fee_env(isolated_db, PAPER_FEE_ENABLED="false")
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))

    service.process_signal(sig.id)

    account_id = service.get_or_create_account()["account_id"]
    assert service.get_snapshot(account_id)["cash"] == 800000.0
    assert service.get_trades(account_id)["items"][0]["fee"] == 0.0


def test_slippage_moves_buy_up_and_sell_down(isolated_db):
    service = _service_with_fee_env(isolated_db, PAPER_FEE_SLIPPAGE_BPS="50")  # 0.5%
    d1 = date(2026, 1, 5)
    d2 = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    _seed_daily(isolated_db, "600519", d2, 100, 100, 100, 100)
    # 无计划买点 -> 按收盘价成交的市价单，滑点全额生效。
    sig = _make_signal(isolated_db, action="buy", entry_high=None, created_at=datetime(2026, 1, 5))
    account_id = service.get_or_create_account()["account_id"]

    service.process_signal(sig.id)
    assert service.get_trades(account_id)["items"][0]["price"] == pytest.approx(100.5)

    # 卖出方向滑点同样不利：卖出价低于当日收盘价。
    sell_sig = _make_signal(isolated_db, action="sell", entry_high=None, created_at=datetime(2026, 1, 6))
    service.process_signal(sell_sig.id)
    assert service.get_trades(account_id)["items"][0]["price"] == pytest.approx(99.5)


def test_limit_buy_is_not_slipped_above_its_limit(isolated_db):
    # 限价买单不会成交在限价之上：当日区间已经打到限价，成交价就是限价本身，
    # 滑点不能把成交价推到 100 之上。
    service = _service_with_fee_env(isolated_db, PAPER_FEE_SLIPPAGE_BPS="50")
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 101, 101, 99, 100.5)
    sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))

    service.process_signal(sig.id)

    trade = service.get_trades(service.get_or_create_account()["account_id"])["items"][0]
    assert trade["price"] == 100.0


def test_hk_stamp_duty_is_charged_on_both_sides(isolated_db, service):
    # 港股印花税 0.1% 双向，明显重于 A股；用 A股的单边规则建模会低估港股成本。
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "hk00700", d1, 100, 100, 100, 100)
    sig = _make_signal(isolated_db, action="buy", code="hk00700", market="hk",
                       entry_high=100.0, created_at=datetime(2026, 1, 5))

    service.process_signal(sig.id)

    trade = service.get_trades(service.get_or_create_account()["account_id"])["items"][0]
    amount = trade["amount"]
    assert trade["fee"] == pytest.approx(
        amount * 0.00025 + amount * 0.001 + amount * 0.000105
    )


def test_buy_sized_to_cash_does_not_overdraw_on_fees(isolated_db, service):
    # 费用在成交额之外另扣。按全部现金下单时若不预留费用，买入后现金会变成负数。
    service.position_weight = 1.0  # 目标 = 全部资产，受可用现金约束
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))

    service.process_signal(sig.id)

    account_id = service.get_or_create_account()["account_id"]
    trade = service.get_trades(account_id)["items"][0]
    assert trade["quantity"] == 9900  # 10,000 股会超出「成交额 + 费用」的现金上限
    assert trade["amount"] + trade["fee"] <= 1000000.0
    assert service.get_snapshot(account_id)["cash"] >= 0


def test_trade_log_fees_reconcile_account_cash(isolated_db, service):
    # 成交流水必须能对平现金：初始资金 - 买入(成交额+费用) + 卖出(成交额-费用) == 现金。
    d1 = date(2026, 1, 5)
    d2 = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    _seed_daily(isolated_db, "600519", d2, 116, 120, 110, 118)
    buy_sig = _make_signal(isolated_db, action="buy", entry_high=100.0, target_price=115.0,
                           created_at=datetime(2026, 1, 5))
    account_id = service.get_or_create_account()["account_id"]

    service.process_signal(buy_sig.id)
    service.run_daily_valuation(account_id, as_of_date=d2)

    expected = 1000000.0
    for trade in service.get_trades(account_id)["items"]:
        if trade["side"] == "buy":
            expected -= trade["amount"] + trade["fee"]
        else:
            expected += trade["amount"] - trade["fee"]
    assert service.get_snapshot(account_id)["cash"] == pytest.approx(expected)


def test_zero_commission_rate_keeps_cn_statutory_fees_only(isolated_db):
    # 佣金率填 0：美股归零，但 A股的印花税/过户费属法定费用、仍照收；
    # 单笔最低佣金 5 元也仍在。文档里承诺的正是这个口径。
    us = _service_with_fee_env(isolated_db, PAPER_FEE_COMMISSION_RATE="0")
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "AAPL", d1, 100, 100, 100, 100)
    sig = _make_signal(isolated_db, action="buy", code="AAPL", market="us",
                       entry_high=100.0, created_at=datetime(2026, 1, 5))
    us.process_signal(sig.id)
    trade = us.get_trades(us.get_or_create_account()["account_id"])["items"][0]
    assert trade["fee"] == 0.0

    clear_bar_cache_for_tests()
    cn = _service_with_fee_env(isolated_db, PAPER_FEE_COMMISSION_RATE="0")
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    cn_sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))
    cn.process_signal(cn_sig.id)
    cn_trade = cn.get_trades(cn.get_or_create_account()["account_id"])["items"][0]
    # 最低佣金 5 元 + 过户费 200000*0.00001 = 2。
    assert cn_trade["fee"] == pytest.approx(5.0 + 200000.0 * 0.00001)


def test_reset_archives_history_and_opens_account_with_new_capital(isolated_db, service):
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))
    service.process_signal(sig.id)

    old_id = service.get_or_create_account()["account_id"]
    old_positions = service.get_positions(old_id)
    old_trades = service.get_trades(old_id)["items"]
    assert old_positions and old_trades

    new_account = service.reset_account(initial_capital=500000.0)

    assert new_account["account_id"] != old_id
    assert new_account["initial_capital"] == 500000.0
    assert new_account["cash"] == 500000.0
    assert new_account["snapshot"]["net_value"] == 500000.0
    assert new_account["snapshot"]["return_pct"] == 0.0

    # 老账户只是被归档：持仓/成交原样留在库里，仍按旧 account_id 可查。
    assert service.paper_repo.get_account(old_id).status == "archived"
    assert service.get_positions(old_id) == old_positions
    assert service.get_trades(old_id)["items"] == old_trades

    # 新账户是空账户，并且从此成为所有入口默认读到的那个。
    assert service.get_positions(new_account["account_id"]) == []
    assert service.get_trades(new_account["account_id"])["items"] == []
    assert service.get_or_create_account()["account_id"] == new_account["account_id"]


def test_reset_consumes_new_signals_into_the_new_account(isolated_db, service):
    d1 = date(2026, 1, 5)
    d2 = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    _seed_daily(isolated_db, "600519", d2, 100, 100, 100, 100)
    first = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))
    service.process_signal(first.id)
    old_id = service.get_or_create_account()["account_id"]
    old_positions = service.get_positions(old_id)

    clear_bar_cache_for_tests()
    new_account = service.reset_account(initial_capital=500000.0)
    new_id = new_account["account_id"]

    # 同一支股票的相同信号在新账户上必须能重新开仓：信号消费记录是按账户隔离的，
    # 重置后旧账户的「已消费」标记不会挡住新账户。
    again = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 6))
    result = service.process_signal(again.id)

    assert result["disposition"] == "opened"
    assert [p["stock_code"] for p in service.get_positions(new_id) if p["status"] == "open"] == ["600519"]
    # 新账户开仓不该回头改动旧账户的持仓。
    assert service.get_positions(old_id) == old_positions


def test_reset_without_capital_uses_configured_default(isolated_db):
    svc = _service_with_fee_env(isolated_db, PAPER_INITIAL_CAPITAL="250000")
    account = svc.reset_account()

    assert account["initial_capital"] == 250000.0
    assert account["cash"] == 250000.0
    assert account["snapshot"]["net_value"] == 250000.0


def test_reset_rejects_invalid_capital_without_touching_the_account(isolated_db, service):
    account_id = service.get_or_create_account()["account_id"]

    for bad in (0.0, -1.0, float("nan"), float("inf")):
        with pytest.raises(ValueError):
            service.reset_account(initial_capital=bad)

    # 校验在归档之前：非法金额不会把账户归档掉、也不会留下半成品账户。
    current = service.get_or_create_account()
    assert current["account_id"] == account_id
    assert current["status"] == "active"


# ----------------------------------------------------------------------
# 成交通知：只走实时路径，回填静音
# ----------------------------------------------------------------------
def test_live_fill_notifies_with_cash_after(isolated_db, service):
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))

    with mock.patch.object(ps, "send_paper_fill_notification", return_value=True) as notifier:
        assert service.process_signal(sig.id)["disposition"] == "opened"

    assert notifier.call_count == 1
    trade = notifier.call_args.args[0]
    assert (trade.stock_code, trade.side, trade.quantity) == ("600519", "buy", 2000.0)
    assert notifier.call_args.kwargs["disposition"] == "opened"
    # 通知里的「成交后现金」必须已经是扣款后的值，而不是成交前的。
    assert notifier.call_args.kwargs["cash_after"] == pytest.approx(1000000.0 - 200000.0 - 52.0)


def test_exit_fill_notifies_as_closed(isolated_db, service):
    d1 = date(2026, 1, 5)
    d2 = date(2026, 1, 6)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    _seed_daily(isolated_db, "600519", d2, 116, 120, 110, 118)
    buy_sig = _make_signal(isolated_db, action="buy", entry_high=100.0, target_price=115.0,
                           created_at=datetime(2026, 1, 5))
    account_id = service.get_or_create_account()["account_id"]
    service.process_signal(buy_sig.id)

    with mock.patch.object(ps, "send_paper_fill_notification", return_value=True) as notifier:
        service.run_daily_valuation(account_id, as_of_date=d2)

    assert notifier.call_count == 1
    assert notifier.call_args.args[0].reason == "take_profit"
    assert notifier.call_args.kwargs["disposition"] == "closed"


def test_backfill_stays_silent(isolated_db, service):
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))
    account_id = service.get_or_create_account()["account_id"]

    with mock.patch.object(ps, "send_paper_fill_notification", return_value=True) as notifier:
        result = service.backfill_history(
            account_id, from_date=date(2026, 1, 1), to_date=date(2026, 1, 31)
        )

    assert result["signals_replayed"] == 1
    # 回填确实落了成交，只是全程不推送。
    assert [t for t in service.get_trades(account_id)["items"] if t["side"] == "buy"]
    notifier.assert_not_called()


def test_notifier_failure_does_not_break_the_fill(isolated_db):
    # 通知渠道整个不可用时，成交、净值与「已消费」标记都必须照常落库：
    # 吞异常发生在 paper_notify 内部，这里用真实实现 + 抛异常的 NotificationService 钉住它。
    svc = _service_with_fee_env(isolated_db, PAPER_NOTIFY_ENABLED="true")
    d1 = date(2026, 1, 5)
    _seed_daily(isolated_db, "600519", d1, 100, 100, 100, 100)
    sig = _make_signal(isolated_db, action="buy", entry_high=100.0, created_at=datetime(2026, 1, 5))

    with mock.patch.object(ps_notify, "NotificationService", side_effect=RuntimeError("boom")):
        result = svc.process_signal(sig.id)

    assert result["disposition"] == "opened"
    account_id = svc.get_or_create_account()["account_id"]
    assert [t["side"] for t in svc.get_trades(account_id)["items"]] == ["buy"]
    assert svc.process_signal(sig.id)["status"] == "skipped"
