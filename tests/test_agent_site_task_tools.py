import json

from src.agent.tools.registry import ToolRegistry
from src.agent.tools.site_task_tools import ALL_SITE_TASK_TOOLS


class FakeTask:
    task_id = "task-123"


def _registry() -> ToolRegistry:
    registry = ToolRegistry()
    for tool in ALL_SITE_TASK_TOOLS:
        registry.register(tool)
    return registry


def test_task_tools_are_task_mode():
    registry = _registry()
    assert len(ALL_SITE_TASK_TOOLS) == 15
    for tool in ALL_SITE_TASK_TOOLS:
        assert tool.policy.execution_mode == "task"
        assert tool.policy.read_only is False
        assert tool.policy.cancellation_safe is False
    assert registry.validate_tool_policies(strict=True) == []


def test_start_stock_analysis_emits_task_envelope(monkeypatch):
    calls = []

    def fake_submit(code, **kwargs):
        calls.append((code, kwargs))
        return FakeTask()

    monkeypatch.setattr(
        "src.agent.tools.site_task_tools.submit_stock_analysis", fake_submit
    )
    payload = json.loads(_registry().execute(
        "start_stock_analysis", **{"stock_code": "600519", "force_refresh": True}
    ))
    assert payload["kind"] == "stock_analysis"
    assert payload["task_id"] == "task-123"
    assert payload["status_endpoint"] == "/api/v1/analysis/status/task-123"
    assert calls[0][0] == "600519"
    assert calls[0][1]["force_refresh"] is True


def test_start_market_review_never_forwards_send_notification(monkeypatch):
    calls = []

    def fake_submit(*, send_notification=False, region=None):
        calls.append({"send_notification": send_notification, "region": region})
        return FakeTask()

    monkeypatch.setattr(
        "src.agent.tools.site_task_tools.submit_market_review", fake_submit
    )
    # 模型仍按旧 schema 传入 send_notification=True：必须被吞掉，不能透传给 submitter。
    payload = json.loads(_registry().execute(
        "start_market_review",
        **{"region": "cn", "send_notification": True},
    ))
    assert payload["kind"] == "market_review"
    assert calls == [{"send_notification": False, "region": "cn"}]


def test_start_market_review_schema_does_not_declare_send_notification():
    tool = next(t for t in ALL_SITE_TASK_TOOLS if t.name == "start_market_review")
    names = {param.name for param in tool.parameters}
    assert "send_notification" not in names
    assert names == {"region"}


def test_run_fund_nav_reviews_has_no_limit_parameter():
    tool = next(t for t in ALL_SITE_TASK_TOOLS if t.name == "run_fund_nav_reviews")
    assert "limit" not in {param.name for param in tool.parameters}


def test_task_tools_declare_write_side_effect():
    for tool in ALL_SITE_TASK_TOOLS:
        assert tool.policy.side_effects == ["write"], tool.name


def test_backfill_paper_signals_resolves_default_account_id(monkeypatch):
    calls = []

    class FakePaperService:
        def get_or_create_account(self):
            # Mirrors PaperService._account_payload: the id key is account_id.
            return {
                "account_id": 7,
                "name": "default",
                "initial_capital": 100000.0,
                "cash": 100000.0,
                "status": "active",
                "snapshot": {},
            }

    def fake_submit(account, from_date, to_date=None):
        calls.append((account, from_date, to_date))
        return FakeTask()

    monkeypatch.setattr("src.services.paper_service.PaperService", FakePaperService)
    monkeypatch.setattr(
        "src.agent.tools.site_task_tools.submit_paper_backfill", fake_submit
    )
    payload = json.loads(_registry().execute(
        "backfill_paper_signals", **{"from_date": "2026-10-01"}
    ))
    assert payload["kind"] == "paper_backfill"
    assert calls[0][0] == 7
    assert calls[0][1].isoformat() == "2026-10-01"


def test_run_paper_auto_trade_emits_task_envelope(monkeypatch):
    calls = []

    def fake_submit(*, account_id=0, lookback_days=None):
        calls.append({"account_id": account_id, "lookback_days": lookback_days})
        return FakeTask()

    monkeypatch.setattr(
        "src.agent.tools.site_task_tools.submit_paper_auto_trade", fake_submit
    )
    payload = json.loads(_registry().execute(
        "run_paper_auto_trade", **{"account_id": 3, "lookback_days": 14}
    ))
    assert payload["kind"] == "paper_auto_trade"
    assert payload["task_id"] == "task-123"
    assert payload["status_endpoint"] == "/api/v1/analysis/status/task-123"
    assert calls == [{"account_id": 3, "lookback_days": 14}]


def test_proactive_tasks_emit_their_own_kinds(monkeypatch):
    calls = []

    def fake_submit(name):
        def _submit(**kwargs):
            calls.append((name, kwargs))
            return FakeTask()
        return _submit

    for name in (
        "submit_proactive_brief",
        "submit_proactive_events",
        "submit_proactive_weekly_review",
        "submit_proactive_opportunity_scan",
        "submit_proactive_data_refresh",
    ):
        monkeypatch.setattr(
            f"src.agent.tools.site_task_tools.{name}", fake_submit(name)
        )

    registry = _registry()
    expectations = [
        ("run_proactive_brief", {"slot": "manual"}, "proactive_brief"),
        ("run_proactive_events", {"max_events": 5}, "proactive_events"),
        ("run_proactive_weekly", {}, "proactive_weekly"),
        ("run_proactive_opportunity", {}, "proactive_opportunity"),
        ("run_proactive_data_refresh", {}, "proactive_data_refresh"),
    ]
    for tool_name, args, kind in expectations:
        payload = json.loads(registry.execute(tool_name, **args))
        assert payload["kind"] == kind
        assert payload["task_id"] == "task-123"

    assert calls == [
        ("submit_proactive_brief", {"slot": "manual"}),
        ("submit_proactive_events", {"max_events": 5}),
        ("submit_proactive_weekly_review", {}),
        ("submit_proactive_opportunity_scan", {}),
        ("submit_proactive_data_refresh", {}),
    ]


def test_run_proactive_events_rejects_non_positive_max_events(monkeypatch):
    def fake_submit(**_kwargs):
        raise AssertionError("invalid max_events must not reach the submitter")

    monkeypatch.setattr(
        "src.agent.tools.site_task_tools.submit_proactive_events", fake_submit
    )
    payload = json.loads(_registry().execute(
        "run_proactive_events", **{"max_events": 0}
    ))
    assert "max_events" in payload["error"]


def test_run_paper_auto_trade_rejects_out_of_range_lookback(monkeypatch):
    def fake_submit(**_kwargs):
        raise AssertionError("invalid lookback must not reach the submitter")

    monkeypatch.setattr(
        "src.agent.tools.site_task_tools.submit_paper_auto_trade", fake_submit
    )
    payload = json.loads(_registry().execute(
        "run_paper_auto_trade", **{"lookback_days": 999}
    ))
    assert "lookback_days" in payload["error"]


def test_run_backtest_forwards_window_and_date_filters(monkeypatch):
    calls = []

    def fake_submit(code, **kwargs):
        calls.append((code, kwargs))
        return FakeTask()

    monkeypatch.setattr("src.agent.tools.site_task_tools.submit_backtest", fake_submit)
    payload = json.loads(_registry().execute("run_backtest", **{
        "code": "600519",
        "force": True,
        "limit": 50,
        "eval_window_days": 5,
        "min_age_days": 3,
        "analysis_date_from": "2026-01-01",
        "analysis_date_to": "2026-03-01",
    }))
    assert payload["kind"] == "backtest_run"
    assert calls[0][0] == "600519"
    assert calls[0][1]["eval_window_days"] == 5
    assert calls[0][1]["min_age_days"] == 3
    assert calls[0][1]["analysis_date_from"].isoformat() == "2026-01-01"
    assert calls[0][1]["analysis_date_to"].isoformat() == "2026-03-01"

    payload = json.loads(_registry().execute("run_backtest", **{
        "analysis_date_from": "not-a-date",
    }))
    assert payload["error"]
    payload = json.loads(_registry().execute("run_backtest", **{
        "analysis_date_from": "2026-03-02",
        "analysis_date_to": "2026-03-01",
    }))
    assert payload["error"]
    assert len(calls) == 1
