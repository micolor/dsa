# -*- coding: utf-8 -*-
"""Natural-language monitor plans: validation, evaluation, cooldown and delivery."""

from __future__ import annotations

import asyncio
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from types import SimpleNamespace

import pandas as pd
import pytest

from src.agent.tools.scheduled_task_tools import create_scheduled_task
from src.services.alert_indicators import (
    evaluate_indicator_alert,
    normalize_indicator_parameters,
)
from src.services.alert_service import (
    AlertEvaluationOverloadedError,
    AlertService,
    _AlertEvaluationExecutor,
    get_alert_evaluation_runtime_status,
)
from src.services.monitor_plan_service import (
    MonitorPlanService,
    _humanize_reason,
    MonitorPlanValidationError,
    _condition_key,
    normalize_monitor_plan_payload,
)
from src.services.scheduled_task_service import _market_for_task
from src.services.proactive_inbox_service import ProactiveInboxService
from src.services.scheduled_task_service import ScheduledTaskService
from src.storage import DatabaseManager


def _db(tmp_path):
    DatabaseManager._instance = None  # type: ignore[attr-defined]
    return DatabaseManager(db_url=f"sqlite:///{tmp_path / 'monitor.db'}")


def _config():
    return SimpleNamespace(
        stock_list=[],
        agent_proactive_quiet_hours="",
        agent_proactive_notify_min_severity="info",
        agent_proactive_notify_route="",
        agent_proactive_notify_retries=0,
        agent_proactive_notify_base_url="",
    )


def _plan_payload(**overrides):
    payload = {
        "description": "宁德时代跌破 180",
        "target_scope": "single_symbol",
        "target": "SZ300750",
        "conditions": [
            {
                "alert_type": "price_cross",
                "parameters": {"direction": "below", "price": 180},
                "severity": "warning",
            }
        ],
        "match_mode": "any",
        "cooldown_minutes": 60,
        "inbox": True,
        "notify": True,
    }
    payload.update(overrides)
    return payload


class _TriggeredAlertService:
    def __init__(self, targets_by_type=None):
        self.calls = []
        self.targets_by_type = targets_by_type or {}

    def evaluate_definition(self, payload, *, config=None, shared_cache=None, timeout_seconds=None):
        self.calls.append(payload)
        alert_type = payload["alert_type"]
        results = self.targets_by_type.get(alert_type, [
            {
                "target": "300750",
                "display_target": "300750",
                "triggered": True,
                "observed_value": 179.5,
                "threshold": 180,
                "message": "price crossed below",
            }
        ])
        triggered = [item for item in results if item.get("triggered")]
        return {
            "status": "triggered" if triggered else "not_triggered",
            "evaluated_count": len(results),
            "triggered_count": len(triggered),
            "target_results": results,
            "message": "ok",
        }


class _Notifier:
    def __init__(self, result=True):
        self.result = result
        self.calls = []

    def send(self, content, **kwargs):
        self.calls.append((content, kwargs))
        return self.result


def test_normalize_monitor_plan_payload_defaults_and_normalization():
    normalized = normalize_monitor_plan_payload(_plan_payload(description="  盯住宁德时代  "))

    assert normalized["description"] == "盯住宁德时代"
    assert normalized["target"] == "300750"
    assert normalized["conditions"] == [
        {
            "alert_type": "price_cross",
            "parameters": {"direction": "below", "price": 180.0},
            "severity": "warning",
        }
    ]
    assert normalized["match_mode"] == "any"
    assert normalized["cooldown_minutes"] == 60
    assert normalized["inbox"] is True
    assert normalized["notify"] is True

    watchlist = normalize_monitor_plan_payload(_plan_payload(target_scope="watchlist", target=""))
    assert watchlist["target"] == "default"
    holdings = normalize_monitor_plan_payload(_plan_payload(target_scope="portfolio_holdings", target=""))
    assert holdings["target"] == "all"


@pytest.mark.parametrize(
    "overrides",
    [
        {"target_scope": "market"},
        {"conditions": []},
        {"conditions": [{"alert_type": "unknown", "parameters": {}}]},
        {"conditions": [{"alert_type": "price_cross", "parameters": {"direction": "below"}}]},
        {"match_mode": "xor"},
        {"cooldown_minutes": 0},
        {"inbox": False, "notify": False},
    ],
)
def test_normalize_monitor_plan_payload_rejects_invalid_input(overrides):
    with pytest.raises(MonitorPlanValidationError):
        normalize_monitor_plan_payload(_plan_payload(**overrides))


def test_evaluate_task_writes_inbox_and_respects_cooldown(tmp_path):
    db = _db(tmp_path)
    notifier = _Notifier()
    now = [datetime(2026, 12, 23, 10, 0)]
    alert_service = _TriggeredAlertService()
    service = MonitorPlanService(
        config=_config(),
        db=db,
        notifier=notifier,
        alert_service=alert_service,
        now_provider=lambda: now[0],
    )
    task = {"id": 7, "name": "监控宁德时代", "payload": _plan_payload()}

    status, message, summary = service.evaluate_task(task)

    assert status == "success"
    assert "命中 1 项" in message
    assert summary["monitor_plan"]["triggered"] == 1
    assert summary["monitor_plan"]["notified"] is True
    assert summary["monitor_plan"]["suppressed"] == 0
    messages = db.list_proactive_messages(["monitor"], limit=10)
    assert len(messages) == 1
    assert messages[0]["message_type"] == "monitor"
    assert messages[0]["title"] == "监控宁德时代"
    assert "宁德时代跌破 180" in messages[0]["content"]
    assert "300750" in messages[0]["content"]
    assert len(notifier.calls) == 1
    inbox = ProactiveInboxService(db=db).list(type="monitor")
    assert inbox["items"][0]["type_label"] == "监控计划"
    assert inbox["items"][0]["stock_code"] == "300750"

    now[0] += timedelta(minutes=10)
    status, message, summary = service.evaluate_task(task)

    assert status == "success"
    assert "冷却期" in message
    assert summary["monitor_plan"]["triggered"] == 0
    assert summary["monitor_plan"]["suppressed"] == 1
    assert len(db.list_proactive_messages(["monitor"], limit=10)) == 1
    assert len(notifier.calls) == 1

    now[0] += timedelta(minutes=61)
    status, message, summary = service.evaluate_task(task)

    assert status == "success"
    assert summary["monitor_plan"]["triggered"] == 1
    assert len(db.list_proactive_messages(["monitor"], limit=10)) == 2


def test_match_mode_all_requires_same_target_to_trigger_every_condition(tmp_path):
    db = _db(tmp_path)
    alert_service = _TriggeredAlertService({
        "price_cross": [
            {"target": "300750", "display_target": "300750", "triggered": True,
             "observed_value": 179, "threshold": 180, "message": "below"},
            {"target": "600519", "display_target": "600519", "triggered": True,
             "observed_value": 1400, "threshold": 1450, "message": "below"},
        ],
        "rsi_threshold": [
            {"target": "300750", "display_target": "300750", "triggered": True,
             "observed_value": 25, "threshold": 30, "message": "rsi low"},
            {"target": "600519", "display_target": "600519", "triggered": False,
             "observed_value": 50, "threshold": 30, "message": "ok"},
        ],
    })
    service = MonitorPlanService(
        config=_config(),
        db=db,
        notifier=_Notifier(),
        alert_service=alert_service,
        now_provider=lambda: datetime(2026, 12, 23, 10, 0),
    )
    payload = _plan_payload(
        target_scope="watchlist",
        target="default",
        match_mode="all",
        conditions=[
            {"alert_type": "price_cross", "parameters": {"direction": "below", "price": 180}},
            {"alert_type": "rsi_threshold", "parameters": {"direction": "below", "period": 12, "threshold": 30}},
        ],
    )
    task = {"id": 8, "name": "自选双条件", "payload": payload}

    status, message, summary = service.evaluate_task(task)

    assert status == "success"
    assert "命中 1 项" in message
    assert summary["monitor_plan"]["triggered"] == 1
    assert len(summary["monitor_plan"]["items"]) == 1
    item = summary["monitor_plan"]["items"][0]
    assert item["target"] == "300750"
    assert len(item["conditions"]) == 2
    content = db.list_proactive_messages(["monitor"], limit=10)[0]["content"]
    assert "300750" in content
    assert "600519" not in content


def test_evaluate_task_fails_when_all_conditions_error(tmp_path):
    db = _db(tmp_path)

    class _BrokenAlertService:
        def evaluate_definition(self, payload, *, config=None, shared_cache=None, timeout_seconds=None):
            return {"status": "evaluation_error", "message": "quote unavailable", "target_results": []}

    service = MonitorPlanService(
        config=_config(),
        db=db,
        alert_service=_BrokenAlertService(),
        now_provider=lambda: datetime(2026, 12, 23, 10, 0),
    )
    task = {"id": 9, "name": "坏计划", "payload": _plan_payload()}

    status, message, summary = service.evaluate_task(task)

    assert status == "failed"
    assert "quote unavailable" in message
    assert summary["monitor_plan"]["failed_conditions"] == 1


def test_alert_evaluate_definition_does_not_persist_rule(tmp_path, monkeypatch):
    db = _db(tmp_path)
    service = AlertService(db)
    seen = {}

    async def fake_evaluate(payloads, monitor, **kwargs):
        seen["payloads"] = payloads
        return [
            {
                "target": payload.effective_target,
                "display_target": payload.display_target,
                "status": "triggered",
                "record_status": "triggered",
                "triggered": True,
                "observed_value": 179.0,
                "threshold": 180.0,
                "message": "ok",
            }
            for payload in payloads
        ]

    monkeypatch.setattr(service, "_evaluate_runtime_payloads", fake_evaluate)

    result = service.evaluate_definition({
        "name": "临时",
        "target_scope": "single_symbol",
        "target": "300750",
        "alert_type": "price_cross",
        "parameters": {"direction": "below", "price": 180},
        "severity": "warning",
    })

    assert result["triggered"] is True
    assert result["triggered_count"] == 1
    assert seen["payloads"][0].effective_target == "300750"
    items, total = service.repo.list_rules(page=1, page_size=10)
    assert total == 0
    assert items == []


def test_scheduled_task_executes_monitor_plan_and_stores_summary(tmp_path, monkeypatch):
    db = _db(tmp_path)
    service = ScheduledTaskService(config=_config(), db=db)
    task = service.create_task({
        "name": "每 15 分钟盯盘",
        "task_type": "monitor_plan",
        "schedule_mode": "interval",
        "interval_minutes": 15,
        "payload": _plan_payload(),
        "trading_day_only": False,
    })
    assert task["payload"]["target"] == "300750"

    def fake_evaluate(self, target_task):
        return (
            "success",
            "监控计划命中 1 项：300750",
            {"monitor_plan": {"conditions": 1, "evaluated": 1, "triggered": 1}},
        )

    class FakeQueue:
        def submit_background_task(self, run_task, **kwargs):
            run_task()
            return SimpleNamespace(task_id=kwargs.get("task_id") or "monitor-task-1")

    monkeypatch.setattr(
        "src.services.monitor_plan_service.MonitorPlanService.evaluate_task",
        fake_evaluate,
    )
    monkeypatch.setattr(
        "src.services.task_queue.get_task_queue",
        lambda: FakeQueue(),
    )

    result = service.execute(task, trigger_source="manual")

    assert result["status"] == "submitted"
    assert result["task_queue_id"]
    runs = db.list_scheduled_task_runs(task_id=task["id"], limit=10)
    assert runs[0]["status"] == "success"
    assert runs[0]["summary"]["monitor_plan"]["triggered"] == 1
    stored_task = service.get_task(task["id"])
    assert stored_task["last_status"] == "success"

    assert db.upsert_monitor_plan_state(
        task_id=task["id"],
        condition_key="1:price_cross:abc",
        target="300750",
        last_triggered_at=datetime(2026, 12, 23, 10, 0),
        cooldown_until=datetime(2026, 12, 23, 11, 0),
        last_status="triggered",
    )["target"] == "300750"
    assert service.delete_task(task["id"]) is True
    assert db.get_monitor_plan_state(task["id"], "1:price_cross:abc", "300750") is None


def test_create_scheduled_task_tool_accepts_monitor_plan(tmp_path, monkeypatch):
    db = _db(tmp_path)
    service = ScheduledTaskService(config=_config(), db=db)
    monkeypatch.setattr(
        "src.agent.tools.scheduled_task_tools._service",
        lambda: service,
    )

    payload = create_scheduled_task.handler(
        name="盯住宁德时代",
        task_type="monitor_plan",
        schedule_mode="interval",
        interval_minutes=15,
        payload=_plan_payload(),
    )

    assert payload["kind"] == "scheduled_task_create"
    task = payload["result"]["task"]
    assert task["task_type"] == "monitor_plan"
    assert task["payload"]["conditions"][0]["alert_type"] == "price_cross"
    assert task["schedule_mode"] == "interval"
    assert task["interval_minutes"] == 15

    invalid = create_scheduled_task.handler(
        name="坏计划",
        task_type="monitor_plan",
        schedule_mode="interval",
        interval_minutes=15,
        payload=_plan_payload(conditions=[]),
    )
    assert "conditions" in invalid["error"]


class _StaticAlertService:
    def __init__(self, result):
        self.result = result
        self.calls = []
        self.timeouts = []

    def evaluate_definition(self, payload, *, config=None, shared_cache=None, timeout_seconds=None):
        self.calls.append((payload, shared_cache))
        self.timeouts.append(timeout_seconds)
        return self.result


def _result(targets):
    triggered = [item for item in targets if item.get("triggered")]
    return {
        "status": "triggered" if triggered else "not_triggered",
        "evaluated_count": len(targets),
        "triggered_count": len(triggered),
        "target_results": targets,
        "message": "ok",
    }


def test_evaluate_task_skips_empty_targets_instead_of_reporting_normal(tmp_path):
    db = _db(tmp_path)
    service = MonitorPlanService(
        config=_config(),
        db=db,
        alert_service=_StaticAlertService({
            "status": "evaluation_error",
            "message": "No targets were evaluated",
            "evaluated_count": 0,
            "target_results": [],
        }),
        now_provider=lambda: datetime(2026, 12, 23, 10, 0),
    )
    task = {
        "id": 21,
        "name": "空持仓监控",
        "payload": _plan_payload(target_scope="portfolio_holdings", target="all"),
    }

    status, message, summary = service.evaluate_task(task)

    assert status == "skipped"
    assert "没有可监控目标" in message
    assert "监控正常" not in message
    assert summary["monitor_plan"]["skipped_conditions"] == 1
    assert summary["monitor_plan"]["failed_conditions"] == 0
    assert summary["monitor_plan"]["usable"] == 0
    assert "没有可监控目标" in summary["monitor_plan"]["status_reason"]


def test_evaluate_task_reports_timeout_as_degraded_not_normal(tmp_path):
    db = _db(tmp_path)
    service = MonitorPlanService(
        config=_config(),
        db=db,
        alert_service=_StaticAlertService(_result([
            {
                "target": "300750",
                "display_target": "300750",
                "status": "not_triggered",
                "record_status": "skipped",
                "triggered": False,
                "message": "dry-run evaluation timed out",
            },
        ])),
        now_provider=lambda: datetime(2026, 12, 23, 10, 0),
    )
    task = {"id": 22, "name": "指标超时", "payload": _plan_payload()}

    status, message, summary = service.evaluate_task(task)

    assert status == "degraded"
    assert "超时" in message
    assert "监控正常" not in message
    assert summary["monitor_plan"]["timeouts"] == 1
    assert summary["monitor_plan"]["skipped"] == 1
    assert summary["monitor_plan"]["usable"] == 0
    assert "超时" in summary["monitor_plan"]["status_reason"]


def test_evaluate_task_marks_partial_skip_as_degraded(tmp_path):
    db = _db(tmp_path)
    service = MonitorPlanService(
        config=_config(),
        db=db,
        alert_service=_StaticAlertService(_result([
            {
                "target": "300750",
                "display_target": "300750",
                "status": "not_triggered",
                "record_status": None,
                "triggered": False,
                "message": "ok",
            },
            {
                "target": "600519",
                "display_target": "600519",
                "status": "not_triggered",
                "record_status": "skipped",
                "triggered": False,
                "message": "No realtime quote available",
            },
        ])),
        now_provider=lambda: datetime(2026, 12, 23, 10, 0),
    )
    task = {
        "id": 23,
        "name": "自选部分跳过",
        "payload": _plan_payload(target_scope="watchlist", target="default"),
    }

    status, message, summary = service.evaluate_task(task)

    assert status == "degraded"
    assert "部分完成" in message
    assert "监控正常" not in message
    assert summary["monitor_plan"]["usable"] == 1
    assert summary["monitor_plan"]["skipped"] == 1


def test_evaluate_task_marks_degraded_data_as_not_completed(tmp_path):
    db = _db(tmp_path)
    service = MonitorPlanService(
        config=_config(),
        db=db,
        alert_service=_StaticAlertService(_result([
            {
                "target": "300750",
                "display_target": "300750",
                "status": "not_triggered",
                "record_status": "degraded",
                "triggered": False,
                "message": "No daily indicator data available",
            },
        ])),
        now_provider=lambda: datetime(2026, 12, 23, 10, 0),
    )
    payload = _plan_payload(conditions=[{
        "alert_type": "rsi_threshold",
        "parameters": {"direction": "below", "period": 12, "threshold": 30},
    }])
    task = {"id": 24, "name": "降级数据", "payload": payload}

    status, message, summary = service.evaluate_task(task)

    assert status == "degraded"
    assert "未完成" in message
    assert "监控正常" not in message
    assert summary["monitor_plan"]["degraded"] == 1
    assert summary["monitor_plan"]["degraded_conditions"] == 1


def test_evaluate_task_total_budget_stops_remaining_conditions(tmp_path):
    db = _db(tmp_path)
    alert_service = _StaticAlertService(_result([
        {
            "target": "300750",
            "display_target": "300750",
            "status": "not_triggered",
            "record_status": None,
            "triggered": False,
            "message": "ok",
        },
    ]))
    service = MonitorPlanService(
        config=_config(),
        db=db,
        alert_service=alert_service,
        now_provider=lambda: datetime(2026, 12, 23, 10, 0),
        evaluation_budget_seconds=0,
    )
    payload = _plan_payload(conditions=[
        {"alert_type": "price_cross", "parameters": {"direction": "below", "price": 180}},
        {"alert_type": "price_cross", "parameters": {"direction": "below", "price": 170}},
    ])
    task = {"id": 25, "name": "预算超时", "payload": payload}

    status, message, summary = service.evaluate_task(task)

    assert len(alert_service.calls) == 1
    assert alert_service.timeouts == [None]
    assert status == "degraded"
    assert "总评估超时" in message
    assert summary["monitor_plan"]["failed_conditions"] == 1
    assert "总评估超时" in summary["monitor_plan"]["status_reason"]


def test_monitor_plan_passes_remaining_budget_to_alert_evaluation(tmp_path):
    db = _db(tmp_path)
    alert_service = _StaticAlertService(_result([
        {
            "target": "300750",
            "display_target": "300750",
            "status": "not_triggered",
            "record_status": None,
            "triggered": False,
            "message": "ok",
        },
    ]))
    service = MonitorPlanService(
        config=_config(),
        db=db,
        alert_service=alert_service,
        now_provider=lambda: datetime(2026, 12, 23, 10, 0),
        evaluation_budget_seconds=5,
    )
    task = {"id": 28, "name": "严格预算", "payload": _plan_payload()}

    service.evaluate_task(task)

    assert len(alert_service.timeouts) == 1
    assert alert_service.timeouts[0] is not None
    assert 0 < alert_service.timeouts[0] <= 5


def test_monitor_plan_surfaces_overflow_targets_as_degraded(tmp_path):
    db = _db(tmp_path)
    alert_service = _StaticAlertService(_result([
        {
            "target": "600519",
            "display_target": "自选股 - 600519",
            "status": "not_triggered",
            "record_status": None,
            "triggered": False,
            "message": "ok",
        },
        {
            "target": "watchlist:default:overflow",
            "display_target": "展开目标超限",
            "status": "not_triggered",
            "record_status": "degraded",
            "triggered": False,
            "message": "Skipped 5 targets over soft cap",
        },
    ]))
    service = MonitorPlanService(
        config=_config(),
        db=db,
        alert_service=alert_service,
        now_provider=lambda: datetime(2026, 12, 23, 10, 0),
    )
    task = {
        "id": 29,
        "name": "大自选",
        "payload": _plan_payload(target_scope="watchlist", target="default"),
    }

    status, message, summary = service.evaluate_task(task)

    assert status == "degraded"
    assert "超过单次评估上限" in message
    assert summary["monitor_plan"]["overflow"] == 5
    assert summary["monitor_plan"]["degraded"] == 1
    assert "超过单次评估上限" in summary["monitor_plan"]["status_reason"]


def test_monitor_plan_cooldown_claim_is_atomic_and_releasable(tmp_path):
    db = _db(tmp_path)
    now = datetime(2026, 12, 23, 10, 0)
    until = now + timedelta(minutes=60)

    assert db.claim_monitor_plan_state(
        task_id=30,
        condition_key="1:price_cross:abc",
        target="300750",
        now=now,
        cooldown_until=until,
    ) is True
    assert db.claim_monitor_plan_state(
        task_id=30,
        condition_key="1:price_cross:abc",
        target="300750",
        now=now,
        cooldown_until=until,
    ) is False

    db.release_monitor_plan_claim(
        task_id=30,
        condition_key="1:price_cross:abc",
        target="300750",
    )
    assert db.claim_monitor_plan_state(
        task_id=30,
        condition_key="1:price_cross:abc",
        target="300750",
        now=now,
        cooldown_until=until,
    ) is True


def test_scheduled_task_skips_overlapping_monitor_plan_run(tmp_path, monkeypatch):
    db = _db(tmp_path)
    service = ScheduledTaskService(config=_config(), db=db)
    task = service.create_task({
        "name": "每 5 分钟盯盘",
        "task_type": "monitor_plan",
        "schedule_mode": "interval",
        "interval_minutes": 5,
        "payload": _plan_payload(),
        "trading_day_only": False,
    })
    active_run_id = db.save_scheduled_task_run(
        task_id=task["id"],
        trigger_source="schedule",
        status="running",
        message="正在检查",
    )
    assert active_run_id is not None

    result = service.execute(task, trigger_source="manual")

    assert result["status"] == "skipped"
    assert "仍在执行中" in result["message"]
    assert len(db.list_scheduled_task_runs(task_id=task["id"], limit=10)) == 1


def test_alert_evaluate_definition_marks_overflow_targets(tmp_path, monkeypatch):
    db = _db(tmp_path)
    config = SimpleNamespace(
        stock_list=[f"{600000 + i}" for i in range(103)],
        alert_expanded_target_limit=100,
    )
    service = AlertService(db)
    monkeypatch.setattr(
        "src.services.alert_service._resolve_stock_trading_day_flags",
        lambda *args, **kwargs: {
            "trading_day_check_enabled": False,
            "market_is_open": True,
        },
    )

    async def fake_evaluate(payloads, monitor, **kwargs):
        results = []
        for payload in payloads:
            rule = payload.rule
            record_status = getattr(rule, "record_status", None)
            results.append({
                "target": payload.effective_target,
                "display_target": payload.display_target,
                "status": "not_triggered",
                "record_status": record_status,
                "triggered": False,
                "observed_value": None,
                "threshold": None,
                "message": getattr(rule, "message", "ok"),
            })
        return results

    monkeypatch.setattr(service, "_evaluate_runtime_payloads", fake_evaluate)

    result = service.evaluate_definition({
        "name": "大自选",
        "target_scope": "watchlist",
        "target": "default",
        "alert_type": "price_cross",
        "parameters": {"direction": "below", "price": 10},
        "severity": "warning",
    }, config=config)

    overflow_items = [
        item for item in result["target_results"]
        if "over soft cap" in str(item.get("message") or "")
    ]
    assert len(overflow_items) == 1
    assert overflow_items[0]["record_status"] == "degraded"
    assert "Skipped 3 targets over soft cap" in overflow_items[0]["message"]
    assert result["degraded_count"] == 1
    assert len(result["target_results"]) == 101


def test_monitor_plan_conditions_share_evaluation_cache(tmp_path):
    db = _db(tmp_path)
    alert_service = _StaticAlertService(_result([
        {
            "target": "300750",
            "display_target": "300750",
            "status": "not_triggered",
            "record_status": None,
            "triggered": False,
            "message": "ok",
        },
    ]))
    service = MonitorPlanService(
        config=_config(),
        db=db,
        alert_service=alert_service,
        now_provider=lambda: datetime(2026, 12, 23, 10, 0),
    )
    payload = _plan_payload(conditions=[
        {"alert_type": "price_cross", "parameters": {"direction": "below", "price": 180}},
        {"alert_type": "price_cross", "parameters": {"direction": "above", "price": 200}},
    ])

    service.evaluate_task({"id": 26, "name": "共享缓存", "payload": payload})

    assert len(alert_service.calls) == 2
    first_cache = alert_service.calls[0][1]
    second_cache = alert_service.calls[1][1]
    assert first_cache is second_cache
    assert isinstance(first_cache, dict)


def test_monitor_plan_prunes_cooldown_states_for_removed_targets(tmp_path):
    db = _db(tmp_path)
    payload = _plan_payload(target_scope="watchlist", target="default")
    normalized = normalize_monitor_plan_payload(payload)
    condition_key = _condition_key(0, normalized["conditions"][0])
    db.upsert_monitor_plan_state(
        task_id=27,
        condition_key=condition_key,
        target="300750",
        last_triggered_at=datetime(2026, 12, 23, 9, 0),
        cooldown_until=datetime(2026, 12, 24, 9, 0),
        last_status="triggered",
    )
    db.upsert_monitor_plan_state(
        task_id=27,
        condition_key=condition_key,
        target="600519",
        last_triggered_at=datetime(2026, 12, 23, 9, 0),
        cooldown_until=datetime(2026, 12, 24, 9, 0),
        last_status="triggered",
    )
    service = MonitorPlanService(
        config=_config(),
        db=db,
        alert_service=_StaticAlertService(_result([
            {
                "target": "300750",
                "display_target": "300750",
                "status": "not_triggered",
                "record_status": None,
                "triggered": False,
                "message": "ok",
            },
        ])),
        now_provider=lambda: datetime(2026, 12, 23, 10, 0),
    )

    service.evaluate_task({"id": 27, "name": "自选清理", "payload": payload})

    assert db.get_monitor_plan_state(27, condition_key, "300750") is not None
    assert db.get_monitor_plan_state(27, condition_key, "600519") is None


def test_indicator_state_trigger_mode_detects_current_condition():
    df = pd.DataFrame({"close": [float(200 - i) for i in range(25)]})
    state_params = normalize_indicator_parameters(
        "rsi_threshold",
        {"direction": "below", "period": 12, "threshold": 30, "trigger_mode": "state"},
    )
    cross_params = normalize_indicator_parameters(
        "rsi_threshold",
        {"direction": "below", "period": 12, "threshold": 30},
    )

    state_eval = evaluate_indicator_alert("rsi_threshold", "300750", state_params, df)
    cross_eval = evaluate_indicator_alert("rsi_threshold", "300750", cross_params, df)

    assert state_params["trigger_mode"] == "state"
    assert "trigger_mode" not in cross_params
    assert state_eval.status == "triggered"
    assert cross_eval.status == "not_triggered"

    with pytest.raises(ValueError):
        normalize_indicator_parameters(
            "rsi_threshold",
            {"direction": "below", "period": 12, "threshold": 30, "trigger_mode": "bad"},
        )


def test_describe_monitor_condition_uses_accurate_price_and_mode_wording():
    from src.services.monitor_plan_service import describe_monitor_condition

    assert "达到或高于 180" in describe_monitor_condition(
        "price_cross", {"direction": "above", "price": 180.0}
    )
    assert "跌至或低于 180" in describe_monitor_condition(
        "price_cross", {"direction": "below", "price": 180.0}
    )
    assert "穿越触发" in describe_monitor_condition(
        "rsi_threshold",
        {"direction": "below", "period": 12, "threshold": 30},
    )
    assert "状态判断" in describe_monitor_condition(
        "rsi_threshold",
        {"direction": "below", "period": 12, "threshold": 30, "trigger_mode": "state"},
    )


def test_market_for_task_infers_overseas_monitor_plan_market():
    assert _market_for_task(
        "monitor_plan",
        {"target_scope": "single_symbol", "target": "AAPL"},
    ) == "us"
    assert _market_for_task(
        "monitor_plan",
        {"target_scope": "single_symbol", "target": "HK00700"},
    ) == "hk"
    assert _market_for_task(
        "monitor_plan",
        {"target_scope": "single_symbol", "target": "300750"},
    ) == "cn"


def test_alert_evaluate_definition_passes_shared_cache(tmp_path, monkeypatch):
    db = _db(tmp_path)
    service = AlertService(db)
    seen = {}

    async def fake_evaluate(payloads, monitor, *, daily_cache=None, report_cache=None, **kwargs):
        seen["monitor"] = monitor
        seen["daily_cache"] = daily_cache
        seen["report_cache"] = report_cache
        return []

    monkeypatch.setattr(service, "_evaluate_runtime_payloads", fake_evaluate)
    cache = {}

    service.evaluate_definition(
        {
            "name": "临时",
            "target_scope": "single_symbol",
            "target": "300750",
            "alert_type": "price_cross",
            "parameters": {"direction": "below", "price": 180},
            "severity": "warning",
        },
        shared_cache=cache,
    )

    assert cache["monitor"] is seen["monitor"]
    assert cache["daily_cache"] is seen["daily_cache"]
    assert cache["report_cache"] is seen["report_cache"]


def test_alert_run_coroutine_does_not_wait_for_timed_out_worker_thread():
    async def scenario():
        task = asyncio.create_task(asyncio.to_thread(time.sleep, 0.4))
        await asyncio.sleep(0.01)
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)

    started = time.monotonic()
    AlertService._run_coroutine(scenario())
    assert time.monotonic() - started < 0.2


def test_alert_evaluate_definition_timeout_is_skipped_and_returns_promptly(tmp_path, monkeypatch):
    db = _db(tmp_path)
    service = AlertService(db)

    async def slow_rule(*args, **kwargs):
        await asyncio.to_thread(time.sleep, 0.4)
        return {"status": "not_triggered", "triggered": False, "message": "too late"}

    monkeypatch.setattr(service, "_evaluate_rule", slow_rule)
    monkeypatch.setattr("src.services.alert_service.DRY_RUN_TARGET_TIMEOUT_SECONDS", 0.02)
    monkeypatch.setattr("src.services.alert_service.DRY_RUN_TOTAL_TIMEOUT_SECONDS", 0.02)
    monkeypatch.setattr(
        "src.services.alert_service.get_open_markets_today",
        lambda: {"cn", "hk", "us"},
    )

    started = time.monotonic()
    result = service.evaluate_definition({
        "name": "超时测试",
        "target_scope": "single_symbol",
        "target": "300750",
        "alert_type": "price_cross",
        "parameters": {"direction": "below", "price": 180},
        "severity": "warning",
    })
    elapsed = time.monotonic() - started

    assert elapsed < 0.2
    assert result["skipped_count"] == 1
    assert result["triggered"] is False
    assert result["target_results"][0]["record_status"] == "skipped"
    assert "timed out" in result["target_results"][0]["message"]



def test_alert_evaluation_executor_bounds_queue_and_tracks_stats():
    executor = _AlertEvaluationExecutor(max_workers=1, max_queue=1)
    release = threading.Event()
    started = threading.Event()

    def blocker():
        started.set()
        release.wait(2)
        return "done"

    try:
        first = executor.submit(blocker)
        assert started.wait(1)
        second = executor.submit(lambda: "queued")

        with pytest.raises(AlertEvaluationOverloadedError):
            executor.submit(lambda: "rejected")

        during = executor.snapshot()
        assert during["active"] == 1
        assert during["queued"] == 1
        assert during["rejected"] == 1
        assert during["submitted"] == 2

        release.set()
        assert first.result(timeout=1) == "done"
        assert second.result(timeout=1) == "queued"

        after = executor.snapshot()
        assert after["active"] == 0
        assert after["queued"] == 0
        assert after["completed"] == 2
        assert after["failed"] == 0
        assert after["rejected"] == 1
    finally:
        release.set()
        ThreadPoolExecutor.shutdown(executor, wait=True)


def test_alert_evaluation_executor_releases_queue_when_future_cancelled():
    executor = _AlertEvaluationExecutor(max_workers=1, max_queue=2)
    release = threading.Event()
    started = threading.Event()

    def blocker():
        started.set()
        release.wait(2)
        return "done"

    try:
        first = executor.submit(blocker)
        assert started.wait(1)
        queued = executor.submit(lambda: "cancelled")
        assert queued.cancel()
        executor.snapshot()

        # Cancellation callback runs on the worker thread that cancelled the
        # queued future; wait briefly for the queue counter to settle.
        deadline = time.monotonic() + 1
        while executor.snapshot()["queued"] and time.monotonic() < deadline:
            time.sleep(0.01)
        assert executor.snapshot()["queued"] == 0

        next_future = executor.submit(lambda: "next")
        release.set()
        assert first.result(timeout=1) == "done"
        assert next_future.result(timeout=1) == "next"
    finally:
        release.set()
        ThreadPoolExecutor.shutdown(executor, wait=True)


def test_alert_evaluation_runtime_status_exposes_observability_fields():
    status = get_alert_evaluation_runtime_status()
    assert status["max_workers"] >= 1
    assert status["max_queue"] >= 1
    for key in (
        "queued",
        "active",
        "submitted",
        "completed",
        "failed",
        "rejected",
        "timed_out",
    ):
        assert isinstance(status[key], int)


def test_alert_evaluate_definition_batches_large_watchlist(tmp_path, monkeypatch):
    db = _db(tmp_path)
    config = SimpleNamespace(stock_list=[f"{600000 + i}" for i in range(250)])
    service = AlertService(db)
    batches = []
    cache_ids = []

    async def fake_evaluate(payloads, monitor, **kwargs):
        batches.append(len(payloads))
        cache_ids.append((id(kwargs.get("daily_cache")), id(kwargs.get("report_cache"))))
        return [{
            "target": payload.effective_target,
            "display_target": payload.display_target,
            "status": "not_triggered",
            "record_status": None,
            "triggered": False,
            "observed_value": None,
            "threshold": None,
            "message": "ok",
        } for payload in payloads]

    monkeypatch.setattr(service, "_evaluate_runtime_payloads", fake_evaluate)
    monkeypatch.setattr(
        "src.services.alert_service._resolve_stock_trading_day_flags",
        lambda *args, **kwargs: {
            "trading_day_check_enabled": False,
            "market_is_open": True,
        },
    )

    result = service.evaluate_definition({
        "name": "大自选",
        "target_scope": "watchlist",
        "target": "default",
        "alert_type": "price_cross",
        "parameters": {"direction": "below", "price": 10},
        "severity": "warning",
    }, config=config, timeout_seconds=5)

    assert batches == [100, 100, 50]
    assert len(set(cache_ids)) == 1
    assert result["evaluated_count"] == 250
    assert result["triggered_count"] == 0
    assert result["degraded_count"] == 0
    assert len(result["target_results"]) == 250


def test_alert_evaluate_definition_skips_remaining_batches_after_budget_exhausted(
    tmp_path,
    monkeypatch,
):
    db = _db(tmp_path)
    config = SimpleNamespace(stock_list=[f"{600000 + i}" for i in range(250)])
    service = AlertService(db)
    call_count = 0

    async def slow_evaluate(payloads, monitor, **kwargs):
        nonlocal call_count
        call_count += 1
        await asyncio.sleep(0.08)
        return [{
            "target": payload.effective_target,
            "display_target": payload.display_target,
            "status": "not_triggered",
            "record_status": None,
            "triggered": False,
            "observed_value": None,
            "threshold": None,
            "message": "ok",
        } for payload in payloads]

    monkeypatch.setattr(service, "_evaluate_runtime_payloads", slow_evaluate)
    monkeypatch.setattr(
        "src.services.alert_service._resolve_stock_trading_day_flags",
        lambda *args, **kwargs: {
            "trading_day_check_enabled": False,
            "market_is_open": True,
        },
    )

    result = service.evaluate_definition({
        "name": "大自选",
        "target_scope": "watchlist",
        "target": "default",
        "alert_type": "price_cross",
        "parameters": {"direction": "below", "price": 10},
        "severity": "warning",
    }, config=config, timeout_seconds=0.05)

    assert call_count == 1
    assert result["evaluated_count"] == 250
    assert result["skipped_count"] == 150
    timeout_items = [
        item for item in result["target_results"]
        if item["record_status"] == "skipped"
    ]
    assert len(timeout_items) == 150
    assert all("timed out" in item["message"] for item in timeout_items)


def test_monitor_plan_humanizes_cap_and_executor_overload_reasons():
    assert "ALERT_EXPANDED_TARGET_LIMIT" in _humanize_reason(
        "Skipped 12 targets over soft cap"
    )
    assert "12 个目标未评估" in _humanize_reason(
        "Skipped 12 targets over soft cap"
    )
    assert _humanize_reason(
        "alert evaluation executor overloaded (active=8, queued=32)"
    ) == "告警评估队列繁忙，请稍后重试"


def test_alert_evaluate_definition_surfaces_executor_overload(tmp_path, monkeypatch):
    db = _db(tmp_path)
    service = AlertService(db)

    def overloaded(coro):
        coro.close()
        raise AlertEvaluationOverloadedError("alert evaluation executor overloaded")

    monkeypatch.setattr(service, "_run_coroutine", overloaded)

    result = service.evaluate_definition({
        "name": "过载测试",
        "target_scope": "single_symbol",
        "target": "300750",
        "alert_type": "price_cross",
        "parameters": {"direction": "below", "price": 180},
        "severity": "warning",
    })

    assert result["status"] == "evaluation_error"
    assert "overloaded" in result["message"]
