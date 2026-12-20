# -*- coding: utf-8 -*-
"""Scheduled task CRUD, calendar occurrences and slot dedup."""

from __future__ import annotations

from datetime import date, datetime
from types import SimpleNamespace

import pytest

from src.services.scheduled_task_service import (
    ScheduledTaskService,
    ScheduledTaskValidationError,
)
from src.storage import DatabaseManager


def _service(tmp_path):
    # DatabaseManager is a process singleton; reset it so each test gets its own file.
    DatabaseManager._instance = None  # type: ignore[attr-defined]
    db = DatabaseManager(db_url=f"sqlite:///{tmp_path / 'scheduled.db'}")
    return ScheduledTaskService(config=SimpleNamespace(stock_list=[]), db=db), db


def test_create_update_list_delete(tmp_path):
    service, _ = _service(tmp_path)

    task = service.create_task(
        {
            "name": "每日复盘",
            "task_type": "market_review",
            "time_of_day": "15:30",
            "weekdays": [0, 1, 2, 3, 4],
            "payload": {"region": "cn", "notify": False},
            "trading_day_only": True,
        }
    )
    assert task["task_type"] == "market_review"
    assert task["weekdays"] == [0, 1, 2, 3, 4]
    assert service.list_tasks()[0]["name"] == "每日复盘"

    updated = service.update_task(task["id"], {"enabled": False, "time_of_day": "16:00"})
    assert updated["enabled"] is False
    assert updated["time_of_day"] == "16:00"

    assert service.delete_task(task["id"]) is True
    assert service.list_tasks() == []


def test_validation_rejects_bad_payload(tmp_path):
    service, _ = _service(tmp_path)

    with pytest.raises(ScheduledTaskValidationError):
        service.create_task(
            {
                "name": "bad",
                "task_type": "screening",
                "time_of_day": "25:00",
                "weekdays": [0],
                "payload": {"strategy": "capital_heat"},
            }
        )
    with pytest.raises(ScheduledTaskValidationError):
        service.create_task(
            {
                "name": "bad",
                "task_type": "agent_prompt",
                "time_of_day": "09:00",
                "weekdays": [0],
                "payload": {"prompt": "hi"},
            }
        )


def test_quick_mode_is_normalized(tmp_path):
    service, _ = _service(tmp_path)

    task = service.create_task(
        {
            "name": "快速行情",
            "task_type": "stock_analysis",
            "time_of_day": "09:00",
            "weekdays": [0],
            "payload": {"stocks": ["600519"], "mode": "quick", "notify": True},
        }
    )

    assert task["payload"]["mode"] == "quick"
    assert task["payload"]["notify"] is True


def test_quick_mode_dispatch_skips_analysis_pipeline(tmp_path, monkeypatch):
    service, _ = _service(tmp_path)
    task = service.create_task(
        {
            "name": "快速行情",
            "task_type": "stock_analysis",
            "time_of_day": "09:00",
            "weekdays": [0],
            "payload": {"stocks": ["600519"], "mode": "quick"},
        }
    )
    calls = []

    class FakeQuick:
        def __init__(self, config):
            self.config = config

        def analyze(self, codes, notify=False):
            calls.append((list(codes), notify))
            return "快速摘要"

    monkeypatch.setattr(
        "src.services.quick_analysis_service.QuickAnalysisService",
        FakeQuick,
    )

    status, message = service._dispatch(task)

    assert status == "success"
    assert message == "快速摘要"
    assert calls == [(["600519"], False)]


def test_data_refresh_and_paper_auto_trade_payloads_are_normalized(tmp_path):
    service, _ = _service(tmp_path)

    refresh = service.create_task(
        {
            "name": "数据刷新",
            "task_type": "data_refresh",
            "time_of_day": "08:40",
            "weekdays": [0, 1, 2, 3, 4],
            "payload": {"strategy": "capital_heat", "market": "cn", "max_results": 20},
        }
    )
    trade = service.create_task(
        {
            "name": "模拟盘执行",
            "task_type": "paper_auto_trade",
            "time_of_day": "16:30",
            "weekdays": [0, 1, 2, 3, 4],
            "payload": {"lookback_days": 7},
        }
    )

    assert refresh["payload"] == {"strategy": "capital_heat", "market": "cn", "max_results": 20}
    assert refresh["task_type"] == "data_refresh"
    assert trade["payload"] == {"lookback_days": 7}

    with pytest.raises(ScheduledTaskValidationError):
        service.create_task(
            {
                "name": "bad",
                "task_type": "paper_auto_trade",
                "time_of_day": "16:30",
                "weekdays": [0],
                "payload": {"lookback_days": 0},
            }
        )


def test_data_refresh_dispatch_runs_screening_and_hotspots(tmp_path, monkeypatch):
    service, _ = _service(tmp_path)
    task = service.create_task(
        {
            "name": "数据刷新",
            "task_type": "data_refresh",
            "time_of_day": "08:40",
            "weekdays": [0, 1, 2, 3, 4],
            "payload": {"strategy": "capital_heat", "market": "cn", "max_results": 20},
            "trading_day_only": False,
        }
    )
    calls = []

    class FakeRefresh:
        def __init__(self, config, *, db=None):
            self.config = config
            self.db = db

        def run(self, *, slot, force, strategy, market, max_results):
            calls.append((slot, force, strategy, market, max_results))
            return {"status": "ok", "candidates": 5, "hotspots": 4}

    class FakeQueue:
        def submit_background_task(self, run_task, **_kwargs):
            run_task()
            return SimpleNamespace(task_id="refresh-task-1")

    monkeypatch.setattr(
        "src.services.proactive_data_refresh_service.ProactiveDataRefreshService",
        FakeRefresh,
    )
    monkeypatch.setattr(
        "src.services.task_queue.get_task_queue",
        lambda: FakeQueue(),
    )

    status, message = service._dispatch(task)

    assert status == "submitted"
    assert "refresh-task-1" in message
    assert calls == [(f"manual:{task['id']}", True, "capital_heat", "cn", 20)]


def test_paper_auto_trade_dispatch_reports_retryable_failure(tmp_path, monkeypatch):
    service, _ = _service(tmp_path)
    task = service.create_task(
        {
            "name": "模拟盘执行",
            "task_type": "paper_auto_trade",
            "time_of_day": "16:30",
            "weekdays": [0, 1, 2, 3, 4],
            "payload": {"lookback_days": 7},
            "trading_day_only": False,
        }
    )
    calls = []

    class FakePaper:
        def __init__(self, db):
            self.db = db

        def auto_trade_once(self, *, lookback_days):
            calls.append(lookback_days)
            return {
                "status": "ok",
                "processed": 1,
                "skipped": 2,
                "unavailable": 1,
                "errors": 0,
            }

    monkeypatch.setattr("src.services.paper_service.PaperService", FakePaper)

    status, message = service._dispatch(task)

    assert status == "failed"
    assert "缺行情 1 条" in message
    assert calls == [7]


def test_paper_auto_trade_dispatch_retries_when_pass_budget_defers(tmp_path, monkeypatch):
    """整轮预算顺延的信号也算未完成，下一次计划执行必须继续消费。"""
    service, _ = _service(tmp_path)
    task = service.create_task(
        {
            "name": "模拟盘执行",
            "task_type": "paper_auto_trade",
            "time_of_day": "16:30",
            "weekdays": [0, 1, 2, 3, 4],
            "payload": {"lookback_days": 7},
            "trading_day_only": False,
        }
    )

    class FakePaper:
        def __init__(self, db):
            self.db = db

        def auto_trade_once(self, *, lookback_days):
            return {
                "status": "ok",
                "processed": 1,
                "skipped": 0,
                "unavailable": 0,
                "deferred": 2,
                "errors": 0,
            }

    monkeypatch.setattr("src.services.paper_service.PaperService", FakePaper)

    status, message = service._dispatch(task)

    assert status == "failed"
    assert "顺延 2 条" in message


def test_calendar_returns_weekday_occurrences(tmp_path):
    service, _ = _service(tmp_path)
    service.create_task(
        {
            "name": "周一选股",
            "task_type": "screening",
            "time_of_day": "09:10",
            "weekdays": [0],
            "payload": {"strategy": "capital_heat", "market": "cn"},
            "trading_day_only": False,
        }
    )

    calendar = service.calendar(date(2026, 11, 9), date(2026, 11, 15))

    slots = [item["scheduled_for"] for item in calendar["occurrences"]]
    assert slots == ["2026-11-09T09:10"]
    assert calendar["occurrences"][0]["status"] in {"missed", "scheduled"}


def test_calendar_maps_run_status_to_occurrence(tmp_path):
    service, db = _service(tmp_path)
    task = service.create_task(
        {
            "name": "周一复盘",
            "task_type": "market_review",
            "time_of_day": "15:30",
            "weekdays": [0],
            "payload": {"region": "cn"},
            "trading_day_only": False,
        }
    )
    scheduled_for = datetime(2026, 11, 9, 15, 30)
    db.save_scheduled_task_run(
        task_id=task["id"],
        trigger_source="schedule",
        status="submitted",
        scheduled_for=scheduled_for,
        slot_key=f"{task['id']}:{scheduled_for.isoformat(timespec='minutes')}",
    )

    calendar = service.calendar(date(2026, 11, 9), date(2026, 11, 9))
    occurrence = next(
        item for item in calendar["occurrences"] if item["task"]["id"] == task["id"]
    )

    assert occurrence["status"] == "submitted"


def test_agent_prompt_dispatch_uses_general_single_agent(tmp_path, monkeypatch):
    service, _ = _service(tmp_path)
    task = service.create_task(
        {
            "name": "持仓周报",
            "task_type": "agent_prompt",
            "time_of_day": "18:00",
            "weekdays": [0],
            "payload": {"prompt": "分析我的持仓风险并列出三个观察点"},
            "trading_day_only": False,
        }
    )
    calls = []

    class FakeExecutor:
        def chat(self, *, message, session_id):
            calls.append((message, session_id))
            return SimpleNamespace(content="结论")

    monkeypatch.setattr(
        "src.agent.factory.build_general_chat_executor",
        lambda config: FakeExecutor(),
    )

    status, message = service._dispatch(task)

    assert status == "success"
    assert message == "结论"
    assert calls == [("分析我的持仓风险并列出三个观察点", f"scheduled:{task['id']}")]


def test_same_schedule_slot_executes_once(tmp_path):
    service, _ = _service(tmp_path)
    task = service.create_task(
        {
            "name": "回测",
            "task_type": "backtest",
            "time_of_day": "09:00",
            "weekdays": [0],
            "payload": {"limit": 10},
            "trading_day_only": False,
        }
    )
    calls = []

    def fake_dispatch(target):
        calls.append(target["id"])
        return "submitted", "ok"

    service._dispatch = fake_dispatch  # type: ignore[assignment]
    slot = datetime(2026, 11, 9, 9, 0)

    first = service.execute(task, trigger_source="schedule", scheduled_for=slot)
    second = service.execute(task, trigger_source="schedule", scheduled_for=slot)

    assert first["status"] == "submitted"
    assert second["status"] == "skipped"
    assert calls == [task["id"]]


def test_run_due_accepts_timezone_aware_now(tmp_path):
    from zoneinfo import ZoneInfo

    service, _ = _service(tmp_path)
    service.create_task(
        {
            "name": "aware",
            "task_type": "market_review",
            "time_of_day": "15:30",
            "weekdays": [0, 1, 2, 3, 4, 5, 6],
            "payload": {"region": "cn"},
            "trading_day_only": False,
        }
    )
    service._dispatch = lambda task: ("submitted", "ok")  # type: ignore[assignment]

    results = service.run_due(datetime(2026, 11, 9, 15, 30, tzinfo=ZoneInfo("Asia/Shanghai")))

    assert results and results[0]["status"] == "submitted"


def test_run_due_only_fires_in_current_minute(tmp_path):
    service, _ = _service(tmp_path)
    service.create_task(
        {
            "name": "盘后复盘",
            "task_type": "market_review",
            "time_of_day": "15:30",
            "weekdays": [0, 1, 2, 3, 4, 5, 6],
            "payload": {"region": "cn"},
            "trading_day_only": False,
        }
    )
    calls = []
    service._dispatch = lambda task: (calls.append(task["id"]), ("submitted", "ok"))[1]  # type: ignore[assignment]

    service.run_due(datetime(2026, 11, 9, 15, 31, 30))
    service.run_due(datetime(2026, 11, 9, 15, 45, 0))

    assert len(calls) == 1


def test_interval_task_runs_due_once_and_advances_without_backfill(tmp_path):
    service, db = _service(tmp_path)
    task = service.create_task(
        {
            "name": "每小时复盘",
            "task_type": "market_review",
            "schedule_mode": "interval",
            "interval_minutes": 30,
            "payload": {"region": "cn"},
            "trading_day_only": False,
        }
    )
    assert task["schedule_mode"] == "interval"
    assert task["interval_minutes"] == 30
    assert task["next_run_at"]

    due = datetime(2026, 11, 9, 9, 0, 0)
    db.set_scheduled_task_next_run(task["id"], due)
    calls = []
    service._dispatch = lambda target: (calls.append(target["id"]), ("success", "ok"))[1]  # type: ignore[assignment]

    first = service.run_due(datetime(2026, 11, 9, 9, 0, 20))
    second = service.run_due(datetime(2026, 11, 9, 9, 0, 20))
    assert len(first) == 1
    assert second == []
    assert calls == [task["id"]]

    advanced = db.get_scheduled_task(task["id"])
    assert advanced is not None
    assert advanced["next_run_at"] == "2026-11-09T09:30:20"

    third = service.run_due(datetime(2026, 11, 9, 9, 31, 0))
    assert len(third) == 1
    assert calls == [task["id"], task["id"]]
    advanced_again = db.get_scheduled_task(task["id"])
    assert advanced_again is not None
    assert advanced_again["next_run_at"] == "2026-11-09T10:01:00"


def test_interval_task_update_recomputes_schedule(tmp_path):
    service, _ = _service(tmp_path)
    task = service.create_task(
        {
            "name": "周期任务",
            "task_type": "agent_task",
            "schedule_mode": "interval",
            "interval_minutes": 60,
            "payload": {"template": "reminder_digest"},
        }
    )
    old_next = task["next_run_at"]

    updated = service.update_task(task["id"], {"interval_minutes": 15})

    assert updated["interval_minutes"] == 15
    assert updated["next_run_at"] != old_next
    assert updated["schedule_mode"] == "interval"

    fixed = service.update_task(
        task["id"],
        {"schedule_mode": "fixed", "time_of_day": "08:30", "weekdays": [0, 1, 2, 3, 4]},
    )
    assert fixed["schedule_mode"] == "fixed"
    assert fixed["interval_minutes"] is None
    assert fixed["time_of_day"] == "08:30"


def test_agent_task_reminder_digest_runs_general_agent_and_writes_inbox(tmp_path, monkeypatch):
    service, db = _service(tmp_path)
    task = service.create_task(
        {
            "name": "持仓提醒汇总",
            "task_type": "agent_task",
            "schedule_mode": "interval",
            "interval_minutes": 60,
            "payload": {
                "template": "reminder_digest",
                "prompt": "重点看回撤",
                "inbox": True,
                "notify": False,
            },
        }
    )
    calls = []

    class FakeExecutor:
        def chat(self, *, message, session_id, tool_allowlist=None):
            calls.append((message, session_id, tool_allowlist))
            return SimpleNamespace(success=True, content="## 提醒\n\n暂无需要操作的变化。")

    class FakeRegistry:
        def list_tools(self):
            return [
                SimpleNamespace(name="get_portfolio_snapshot", policy=SimpleNamespace(read_only=True)),
                SimpleNamespace(name="run_paper_auto_trade", policy=SimpleNamespace(read_only=False)),
            ]

    monkeypatch.setattr(
        "src.agent.factory.build_general_chat_executor",
        lambda config: FakeExecutor(),
    )
    monkeypatch.setattr(
        "src.agent.factory.get_tool_registry",
        lambda: FakeRegistry(),
    )

    status, message = service._dispatch(task)

    assert status == "success"
    assert message == "## 提醒\n\n暂无需要操作的变化。"
    assert len(calls) == 1
    prompt, session_id, tool_allowlist = calls[0]
    assert session_id == f"scheduled:{task['id']}"
    assert "只做提醒" in prompt
    assert "重点看回撤" in prompt
    assert "run_paper_auto_trade" not in prompt
    assert tool_allowlist == ("get_portfolio_snapshot",)

    messages = db.list_proactive_messages(["scheduled"])
    assert len(messages) == 1
    assert messages[0]["title"] == "持仓提醒汇总"
    assert "暂无需要操作的变化" in messages[0]["content"]


def test_agent_task_paper_review_prompt_respects_autonomy(tmp_path, monkeypatch):
    service, _ = _service(tmp_path)
    calls = []

    class FakeExecutor:
        def chat(self, *, message, session_id, tool_allowlist=None):
            calls.append((message, session_id, tool_allowlist))
            return SimpleNamespace(success=True, content="评估完成")

    monkeypatch.setattr(
        "src.agent.factory.build_general_chat_executor",
        lambda config: FakeExecutor(),
    )
    class FakeRegistry:
        def list_tools(self):
            return [
                SimpleNamespace(name="get_paper_view", policy=SimpleNamespace(read_only=True)),
                SimpleNamespace(name="run_paper_auto_trade", policy=SimpleNamespace(read_only=False)),
            ]

    monkeypatch.setattr(
        "src.agent.factory.get_tool_registry",
        lambda: FakeRegistry(),
    )

    advisory = service.create_task(
        {
            "name": "模拟盘评估",
            "task_type": "agent_task",
            "schedule_mode": "interval",
            "interval_minutes": 60,
            "payload": {"template": "paper_review", "autonomy": "advisory", "inbox": False},
        }
    )
    auto = service.create_task(
        {
            "name": "模拟盘自动评估",
            "task_type": "agent_task",
            "schedule_mode": "interval",
            "interval_minutes": 60,
            "payload": {
                "template": "paper_review",
                "autonomy": "auto_paper",
                "lookback_days": 5,
                "inbox": False,
            },
        }
    )

    assert service._dispatch(advisory)[0] == "success"
    assert "不要调用任何交易" in calls[0][0]
    assert calls[0][2] == ("get_paper_view",)
    assert service._dispatch(auto)[0] == "success"
    assert "run_paper_auto_trade" in calls[1][0]
    assert "回看 5 天" in calls[1][0]
    assert calls[1][2] == ("get_paper_view", "run_paper_auto_trade")


def test_agent_task_validation(tmp_path):
    service, _ = _service(tmp_path)

    with pytest.raises(ScheduledTaskValidationError):
        service.create_task(
            {
                "name": "bad",
                "task_type": "agent_task",
                "schedule_mode": "interval",
                "interval_minutes": 60,
                "payload": {"template": "unknown"},
            }
        )
    with pytest.raises(ScheduledTaskValidationError):
        service.create_task(
            {
                "name": "bad",
                "task_type": "agent_task",
                "schedule_mode": "interval",
                "interval_minutes": 0,
                "payload": {"template": "reminder_digest"},
            }
        )
    with pytest.raises(ScheduledTaskValidationError):
        service.create_task(
            {
                "name": "bad",
                "task_type": "agent_task",
                "schedule_mode": "interval",
                "interval_minutes": 60,
                "payload": {"template": "custom", "prompt": "hi"},
            }
        )


def test_agent_task_runs_in_background_with_budget_and_run_summary(tmp_path, monkeypatch):
    import time

    service, db = _service(tmp_path)
    task = service.create_task(
        {
            "name": "后台提醒汇总",
            "task_type": "agent_task",
            "schedule_mode": "interval",
            "interval_minutes": 60,
            "payload": {
                "template": "reminder_digest",
                "timeout_seconds": 45,
                "max_steps": 3,
                "inbox": False,
                "notify": False,
            },
            "trading_day_only": False,
        }
    )
    calls = []

    class FakeExecutor:
        def __init__(self):
            self.timeout_seconds = 0
            self.max_steps = 0

        def chat(self, *, message, session_id, tool_allowlist=None):
            calls.append((message, session_id, self.timeout_seconds, self.max_steps))
            return SimpleNamespace(
                success=True,
                content="后台执行完成",
                model="fake-model",
                total_steps=2,
                total_tokens=120,
                tool_calls_log=[{"tool": "get_portfolio_snapshot"}, {"tool": "get_daily_history"}],
            )

    class FakeRegistry:
        def list_tools(self):
            return [
                SimpleNamespace(name="get_portfolio_snapshot", policy=SimpleNamespace(read_only=True)),
                SimpleNamespace(name="get_daily_history", policy=SimpleNamespace(read_only=True)),
            ]

    monkeypatch.setattr(
        "src.agent.factory.build_general_chat_executor",
        lambda config: FakeExecutor(),
    )
    monkeypatch.setattr(
        "src.agent.factory.get_tool_registry",
        lambda: FakeRegistry(),
    )

    started = service.execute(task, trigger_source="manual")

    assert started["status"] == "submitted"
    assert started["task_queue_id"]
    deadline = time.time() + 5
    runs = []
    while time.time() < deadline:
        runs = db.list_scheduled_task_runs(task_id=task["id"], limit=10)
        if runs and runs[0]["status"] != "running":
            break
        time.sleep(0.05)

    assert runs
    assert runs[0]["status"] == "success"
    assert runs[0]["message"] == "后台执行完成"
    assert runs[0]["task_queue_id"] == started["task_queue_id"]
    summary = runs[0]["summary"]
    assert summary["budget"] == {"timeout_seconds": 45, "max_steps": 3}
    assert summary["tool_calls"] == 2
    assert summary["total_tokens"] == 120
    assert summary["model"] == "fake-model"
    assert summary["duration_ms"] >= 0
    assert calls and calls[0][2:] == (45, 3)
    refreshed = db.get_scheduled_task(task["id"])
    assert refreshed["last_status"] == "success"
    assert refreshed["last_message"] == "后台执行完成"


def test_agent_budget_validation(tmp_path):
    service, _ = _service(tmp_path)

    with pytest.raises(ScheduledTaskValidationError):
        service.create_task(
            {
                "name": "bad budget",
                "task_type": "agent_task",
                "time_of_day": "09:00",
                "weekdays": [0],
                "payload": {"template": "reminder_digest", "timeout_seconds": 5},
            }
        )
    with pytest.raises(ScheduledTaskValidationError):
        service.create_task(
            {
                "name": "bad steps",
                "task_type": "agent_prompt",
                "time_of_day": "09:00",
                "weekdays": [0],
                "payload": {"prompt": "总结一下当前持仓", "max_steps": 99},
            }
        )
