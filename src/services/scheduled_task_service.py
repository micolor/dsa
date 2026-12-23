# -*- coding: utf-8 -*-
"""User-defined recurring tasks and their calendar occurrences."""

from __future__ import annotations

import logging
import time as time_module
import uuid
from datetime import date, datetime, time, timedelta
from typing import Any, Dict, List, Optional
from zoneinfo import ZoneInfo

from src.config import Config, get_config
from src.storage import DatabaseManager

logger = logging.getLogger(__name__)
MARKET_TZ = ZoneInfo("Asia/Shanghai")

TASK_TYPES = (
    "stock_analysis",
    "market_review",
    "screening",
    "data_refresh",
    "paper_auto_trade",
    "backtest",
    "agent_prompt",
    "agent_task",
    "monitor_plan",
)
AGENT_TASK_TEMPLATES = ("custom", "paper_review", "reminder_digest")
AGENT_TASK_AUTONOMY_MODES = ("advisory", "auto_paper")
SCHEDULE_MODES = ("fixed", "interval")
MAX_INTERVAL_MINUTES = 43200
RUN_STATUS_LABELS = {
    "running": "执行中",
    "submitted": "已提交",
    "success": "成功",
    "degraded": "部分完成",
    "failed": "失败",
    "skipped": "已跳过",
    "missed": "未执行",
    "scheduled": "待执行",
}
MAX_RANGE_DAYS = 92
AGENT_TIMEOUT_SECONDS_DEFAULT = 180
AGENT_TIMEOUT_SECONDS_MIN = 10
AGENT_TIMEOUT_SECONDS_MAX = 1800
AGENT_MAX_STEPS_DEFAULT = 10
AGENT_MAX_STEPS_MIN = 1
AGENT_MAX_STEPS_MAX = 30
AGENT_TASK_TYPES = ("agent_task", "agent_prompt")
MONITOR_PLAN_ACTIVE_RUN_STALE_MINUTES = 30


class ScheduledTaskValidationError(ValueError):
    """Raised when a scheduled-task payload is invalid."""


def _parse_time(value: str) -> time:
    try:
        hour, minute = str(value or "").split(":", 1)
        hour_i, minute_i = int(hour), int(minute)
    except (TypeError, ValueError):
        raise ScheduledTaskValidationError("time_of_day 必须是 HH:MM") from None
    if not (0 <= hour_i <= 23 and 0 <= minute_i <= 59):
        raise ScheduledTaskValidationError("time_of_day 必须是 HH:MM")
    return time(hour=hour_i, minute=minute_i)


def _normalize_weekdays(value: Any) -> List[int]:
    if value is None:
        return list(range(7))
    if not isinstance(value, (list, tuple)) or not value:
        raise ScheduledTaskValidationError("weekdays 必须是非空数组（0=周一 ... 6=周日）")
    days: List[int] = []
    for item in value:
        try:
            day = int(item)
        except (TypeError, ValueError):
            raise ScheduledTaskValidationError("weekdays 只能包含 0-6 的整数") from None
        if not 0 <= day <= 6:
            raise ScheduledTaskValidationError("weekdays 只能包含 0-6 的整数")
        days.append(day)
    return sorted(set(days))


def _normalize_schedule_mode(value: Any) -> str:
    mode = str(value or "fixed").strip().lower()
    if mode not in SCHEDULE_MODES:
        raise ScheduledTaskValidationError("schedule_mode 只支持 fixed / interval")
    return mode


def _normalize_interval_minutes(value: Any) -> int:
    try:
        minutes = int(value)
    except (TypeError, ValueError):
        raise ScheduledTaskValidationError("interval_minutes 必须是整数") from None
    if not 1 <= minutes <= MAX_INTERVAL_MINUTES:
        raise ScheduledTaskValidationError(
            f"interval_minutes 必须在 1-{MAX_INTERVAL_MINUTES} 之间"
        )
    return minutes


def _naive_now() -> datetime:
    return datetime.now(MARKET_TZ).replace(tzinfo=None)


def _parse_iso_naive(value: Any) -> Optional[datetime]:
    if not value:
        return None
    if isinstance(value, datetime):
        return value.replace(tzinfo=None) if value.tzinfo is not None else value
    try:
        parsed = datetime.fromisoformat(str(value))
    except ValueError:
        return None
    return parsed.replace(tzinfo=None) if parsed.tzinfo is not None else parsed


def _string_list(value: Any, field: str, limit: int = 50) -> List[str]:
    if value in (None, "", []):
        return []
    if not isinstance(value, (list, tuple)):
        raise ScheduledTaskValidationError(f"{field} 必须是数组")
    codes = [str(item).strip() for item in value if str(item).strip()]
    return codes[:limit]


def _market_for_task(task_type: str, payload: Dict[str, Any]) -> str:
    if task_type == "market_review":
        region = str(payload.get("region") or "cn").split(",")[0].strip().lower()
        return region or "cn"
    if task_type in ("screening", "data_refresh"):
        return str(payload.get("market") or "cn").strip().lower()
    if task_type == "monitor_plan":
        target_scope = str(payload.get("target_scope") or "").strip().lower()
        target = str(payload.get("target") or "").strip()
        if target_scope == "single_symbol" and target:
            try:
                from data_provider.base import normalize_stock_code
                from src.core.trading_calendar import get_market_for_stock

                market = get_market_for_stock(normalize_stock_code(target))
                if market:
                    return market
            except Exception as exc:
                logger.debug("[ScheduledTask] infer monitor plan market failed: %s", exc)
        return "cn"
    return "cn"


def _normalize_agent_budget(data: Dict[str, Any]) -> Dict[str, int]:
    try:
        timeout_seconds = int(data.get("timeout_seconds", AGENT_TIMEOUT_SECONDS_DEFAULT))
    except (TypeError, ValueError):
        raise ScheduledTaskValidationError("timeout_seconds 必须是整数") from None
    if not AGENT_TIMEOUT_SECONDS_MIN <= timeout_seconds <= AGENT_TIMEOUT_SECONDS_MAX:
        raise ScheduledTaskValidationError(
            f"timeout_seconds 必须在 {AGENT_TIMEOUT_SECONDS_MIN}-{AGENT_TIMEOUT_SECONDS_MAX} 之间"
        )
    try:
        max_steps = int(data.get("max_steps", AGENT_MAX_STEPS_DEFAULT))
    except (TypeError, ValueError):
        raise ScheduledTaskValidationError("max_steps 必须是整数") from None
    if not AGENT_MAX_STEPS_MIN <= max_steps <= AGENT_MAX_STEPS_MAX:
        raise ScheduledTaskValidationError(
            f"max_steps 必须在 {AGENT_MAX_STEPS_MIN}-{AGENT_MAX_STEPS_MAX} 之间"
        )
    return {"timeout_seconds": timeout_seconds, "max_steps": max_steps}


def normalize_payload(task_type: str, payload: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """Validate and normalize a type-specific payload."""
    if task_type not in TASK_TYPES:
        raise ScheduledTaskValidationError(f"不支持的任务类型: {task_type}")
    data = payload if isinstance(payload, dict) else {}

    if task_type == "stock_analysis":
        report_type = str(data.get("report_type") or "detailed").strip()
        mode = str(data.get("mode") or "standard").strip().lower()
        if report_type not in {"brief", "detailed"}:
            raise ScheduledTaskValidationError("report_type 只支持 brief / detailed")
        if mode not in {"standard", "quick"}:
            raise ScheduledTaskValidationError("mode 只支持 standard / quick")
        return {
            "stocks": _string_list(data.get("stocks"), "stocks"),
            "report_type": report_type,
            "force_refresh": bool(data.get("force_refresh", False)),
            "mode": mode,
            "notify": bool(data.get("notify", False)),
        }
    if task_type == "market_review":
        region = str(data.get("region") or "cn").strip().lower()
        if region not in {"cn", "hk", "us"}:
            raise ScheduledTaskValidationError("region 只支持 cn / hk / us")
        return {"region": region, "notify": bool(data.get("notify", False))}
    if task_type in ("screening", "data_refresh"):
        strategy = str(data.get("strategy") or "capital_heat").strip()
        market = str(data.get("market") or "cn").strip().lower()
        if not strategy:
            raise ScheduledTaskValidationError("strategy 不能为空")
        if market not in {"cn", "hk", "us"}:
            raise ScheduledTaskValidationError("market 只支持 cn / hk / us")
        try:
            max_results = int(data.get("max_results", 20))
        except (TypeError, ValueError):
            raise ScheduledTaskValidationError("max_results 必须是整数") from None
        if not 1 <= max_results <= 100:
            raise ScheduledTaskValidationError("max_results 必须在 1-100 之间")
        return {"strategy": strategy, "market": market, "max_results": max_results}
    if task_type == "paper_auto_trade":
        try:
            lookback_days = int(data.get("lookback_days", 7))
        except (TypeError, ValueError):
            raise ScheduledTaskValidationError("lookback_days 必须是整数") from None
        if not 1 <= lookback_days <= 365:
            raise ScheduledTaskValidationError("lookback_days 必须在 1-365 之间")
        return {"lookback_days": lookback_days}
    if task_type == "backtest":
        code = str(data.get("code") or "").strip().upper() or None
        try:
            limit = int(data.get("limit", 200))
        except (TypeError, ValueError):
            raise ScheduledTaskValidationError("limit 必须是整数") from None
        if not 1 <= limit <= 1000:
            raise ScheduledTaskValidationError("limit 必须在 1-1000 之间")
        return {"code": code, "force": bool(data.get("force", False)), "limit": limit}

    if task_type == "monitor_plan":
        from src.services.monitor_plan_service import (
            MonitorPlanValidationError,
            normalize_monitor_plan_payload,
        )

        try:
            return normalize_monitor_plan_payload(data)
        except MonitorPlanValidationError as exc:
            raise ScheduledTaskValidationError(str(exc)) from exc

    if task_type == "agent_task":
        template = str(data.get("template") or "custom").strip().lower()
        if template not in AGENT_TASK_TEMPLATES:
            raise ScheduledTaskValidationError(
                "agent_task 的 template 只支持 custom / paper_review / reminder_digest"
            )
        prompt = str(data.get("prompt") or "").strip()
        if template == "custom" and len(prompt) < 5:
            raise ScheduledTaskValidationError("agent_task 的 prompt 至少 5 个字符")
        if len(prompt) > 2000:
            raise ScheduledTaskValidationError("agent_task 的 prompt 不能超过 2000 个字符")
        autonomy = str(data.get("autonomy") or "advisory").strip().lower()
        if autonomy not in AGENT_TASK_AUTONOMY_MODES:
            raise ScheduledTaskValidationError("autonomy 只支持 advisory / auto_paper")
        if template != "paper_review":
            autonomy = "advisory"
        lookback_days = 7
        if template == "paper_review":
            try:
                lookback_days = int(data.get("lookback_days", 7))
            except (TypeError, ValueError):
                raise ScheduledTaskValidationError("lookback_days 必须是整数") from None
            if not 1 <= lookback_days <= 365:
                raise ScheduledTaskValidationError("lookback_days 必须在 1-365 之间")
        return {
            "template": template,
            "prompt": prompt,
            "autonomy": autonomy,
            "lookback_days": lookback_days,
            "notify": bool(data.get("notify", False)),
            "inbox": bool(data.get("inbox", True)),
            **_normalize_agent_budget(data),
        }

    prompt = str(data.get("prompt") or "").strip()
    if len(prompt) < 5:
        raise ScheduledTaskValidationError("agent_prompt 的 prompt 至少 5 个字符")
    if len(prompt) > 2000:
        raise ScheduledTaskValidationError("agent_prompt 的 prompt 不能超过 2000 个字符")
    return {
        "prompt": prompt,
        "notify": bool(data.get("notify", False)),
        **_normalize_agent_budget(data),
    }


class ScheduledTaskService:
    def __init__(
        self,
        config: Optional[Config] = None,
        db: Optional[DatabaseManager] = None,
        notifier: Optional[Any] = None,
    ) -> None:
        self.config = config or get_config()
        self.db = db or DatabaseManager.get_instance()
        self.notifier = notifier

    def _next_fixed_run(self, task: Dict[str, Any], now: Optional[datetime] = None) -> Optional[str]:
        if task.get("schedule_mode") == "interval":
            return task.get("next_run_at")
        try:
            slot_time = _parse_time(str(task.get("time_of_day") or ""))
            weekdays = set(int(day) for day in task.get("weekdays") or [])
        except (ScheduledTaskValidationError, TypeError, ValueError):
            return None
        if not weekdays:
            return None
        current = now or _naive_now()
        if current.tzinfo is not None:
            current = current.replace(tzinfo=None)
        for offset in range(0, 15):
            day = current.date() + timedelta(days=offset)
            if day.weekday() not in weekdays:
                continue
            candidate = datetime.combine(day, slot_time)
            if candidate > current:
                return candidate.isoformat(timespec="seconds")
        return None

    def _with_schedule_view(self, task: Dict[str, Any], now: Optional[datetime] = None) -> Dict[str, Any]:
        result = dict(task)
        if result.get("schedule_mode") != "interval":
            result["next_run_at"] = self._next_fixed_run(result, now=now)
        elif result.get("next_run_at"):
            result["next_run_at"] = str(result["next_run_at"])
        return result

    # ------------------------------------------------------------------
    # CRUD
    # ------------------------------------------------------------------
    def list_tasks(self, *, enabled_only: bool = False) -> List[Dict[str, Any]]:
        return [
            self._with_schedule_view(task)
            for task in self.db.list_scheduled_tasks(enabled_only=enabled_only)
        ]

    def get_task(self, task_id: int) -> Optional[Dict[str, Any]]:
        task = self.db.get_scheduled_task(int(task_id))
        return self._with_schedule_view(task) if task is not None else None

    def create_task(self, data: Dict[str, Any]) -> Dict[str, Any]:
        task_type = str(data.get("task_type") or "").strip()
        name = str(data.get("name") or "").strip()
        if not name:
            raise ScheduledTaskValidationError("name 不能为空")
        schedule_mode = _normalize_schedule_mode(data.get("schedule_mode"))
        if schedule_mode == "interval":
            interval_minutes = _normalize_interval_minutes(data.get("interval_minutes"))
            time_of_day = str(data.get("time_of_day") or "00:00")
            _parse_time(time_of_day)
            weekdays = _normalize_weekdays(data.get("weekdays"))
            next_run_at = _naive_now() + timedelta(minutes=interval_minutes)
        else:
            _parse_time(str(data.get("time_of_day") or ""))
            interval_minutes = None
            time_of_day = str(data.get("time_of_day"))
            weekdays = _normalize_weekdays(data.get("weekdays"))
            next_run_at = None
        payload = normalize_payload(task_type, data.get("payload"))
        task = self.db.create_scheduled_task(
            name=name[:120],
            task_type=task_type,
            payload=payload,
            weekdays=weekdays,
            time_of_day=time_of_day,
            enabled=bool(data.get("enabled", True)),
            trading_day_only=bool(data.get("trading_day_only", True)),
            schedule_mode=schedule_mode,
            interval_minutes=interval_minutes,
            next_run_at=next_run_at,
        )
        return self._with_schedule_view(task)

    def update_task(self, task_id: int, data: Dict[str, Any]) -> Dict[str, Any]:
        existing = self.get_task(task_id)
        if existing is None:
            raise KeyError(task_id)
        fields: Dict[str, Any] = {}
        if "name" in data:
            name = str(data.get("name") or "").strip()
            if not name:
                raise ScheduledTaskValidationError("name 不能为空")
            fields["name"] = name[:120]
        task_type = str(data.get("task_type") or existing["task_type"])
        if "task_type" in data:
            if task_type not in TASK_TYPES:
                raise ScheduledTaskValidationError(f"不支持的任务类型: {task_type}")
            fields["task_type"] = task_type
        if "payload" in data:
            fields["payload"] = normalize_payload(task_type, data.get("payload"))
        schedule_mode = _normalize_schedule_mode(
            data.get("schedule_mode", existing.get("schedule_mode") or "fixed")
        )
        if "schedule_mode" in data or schedule_mode != (existing.get("schedule_mode") or "fixed"):
            fields["schedule_mode"] = schedule_mode
        if "weekdays" in data:
            fields["weekdays"] = _normalize_weekdays(data.get("weekdays"))
        if "time_of_day" in data:
            raw_time = str(data.get("time_of_day") or ("00:00" if schedule_mode == "interval" else ""))
            _parse_time(raw_time)
            fields["time_of_day"] = raw_time
        if schedule_mode == "fixed":
            if not fields.get("time_of_day") and not existing.get("time_of_day"):
                _parse_time("")
            if "interval_minutes" in data or existing.get("interval_minutes") is not None:
                fields["interval_minutes"] = None
                fields["next_run_at"] = None
            elif existing.get("schedule_mode") == "interval":
                fields["interval_minutes"] = None
                fields["next_run_at"] = None
        else:
            interval_minutes = _normalize_interval_minutes(
                data.get("interval_minutes", existing.get("interval_minutes"))
            )
            schedule_changed = (
                "schedule_mode" in data
                or "interval_minutes" in data
                or existing.get("schedule_mode") != "interval"
            )
            fields["interval_minutes"] = interval_minutes
            if schedule_changed or not existing.get("next_run_at"):
                fields["next_run_at"] = _naive_now() + timedelta(minutes=interval_minutes)
            if not fields.get("time_of_day") and not existing.get("time_of_day"):
                fields["time_of_day"] = "00:00"
        if "enabled" in data:
            fields["enabled"] = bool(data.get("enabled"))
            if fields["enabled"] and schedule_mode == "interval":
                interval_minutes = int(
                    fields.get("interval_minutes", existing.get("interval_minutes")) or 0
                )
                next_run = _parse_iso_naive(fields.get("next_run_at", existing.get("next_run_at")))
                if interval_minutes > 0 and (next_run is None or next_run <= _naive_now()):
                    fields["interval_minutes"] = interval_minutes
                    fields["next_run_at"] = _naive_now() + timedelta(minutes=interval_minutes)
        elif schedule_mode == "interval" and not fields.get("next_run_at") and not existing.get("next_run_at"):
            interval_minutes = int(fields.get("interval_minutes", existing.get("interval_minutes")) or 0)
            if interval_minutes > 0:
                fields["next_run_at"] = _naive_now() + timedelta(minutes=interval_minutes)
        if "trading_day_only" in data:
            fields["trading_day_only"] = bool(data.get("trading_day_only"))
        updated = self.db.update_scheduled_task(int(task_id), fields)
        if updated is None:
            raise KeyError(task_id)
        if (
            ("payload" in data or task_type != existing.get("task_type"))
            and (existing.get("task_type") == "monitor_plan" or task_type == "monitor_plan")
        ):
            # Condition keys include normalized parameters, but clearing on any
            # edit keeps cooldown state strictly aligned with the edited plan.
            self.db.delete_monitor_plan_states(int(task_id))
        return self._with_schedule_view(updated)

    def delete_task(self, task_id: int) -> bool:
        return self.db.delete_scheduled_task(int(task_id))

    def set_enabled(self, task_id: int, enabled: bool) -> Dict[str, Any]:
        return self.update_task(task_id, {"enabled": bool(enabled)})

    # ------------------------------------------------------------------
    # Calendar
    # ------------------------------------------------------------------
    def calendar(self, start: date, end: date) -> Dict[str, Any]:
        if end < start:
            raise ScheduledTaskValidationError("end 不能早于 start")
        if (end - start).days + 1 > MAX_RANGE_DAYS:
            raise ScheduledTaskValidationError(f"日历范围最多 {MAX_RANGE_DAYS} 天")
        now = datetime.now(MARKET_TZ)
        tasks = self.list_tasks()
        runs = self.db.list_scheduled_task_runs(
            since=datetime.combine(start, time.min),
            until=datetime.combine(end + timedelta(days=1), time.min),
            limit=1000,
        )
        runs_by_slot = {}
        for run in runs:
            if not run.get("scheduled_for"):
                continue
            try:
                slot_key = datetime.fromisoformat(run["scheduled_for"]).isoformat(timespec="minutes")
            except ValueError:
                continue
            runs_by_slot[slot_key] = run

        occurrences: List[Dict[str, Any]] = []
        current = start
        while current <= end:
            weekday = current.weekday()
            for task in tasks:
                if not task["enabled"]:
                    continue
                # Interval tasks are scheduled by next_run_at and are not expanded
                # into the legacy day-grid calendar; the task list shows their
                # cycle and next run instead.
                if task.get("schedule_mode") == "interval":
                    continue
                if weekday not in task["weekdays"]:
                    continue
                slot_time = _parse_time(task["time_of_day"])
                slot_at = datetime.combine(current, slot_time)
                occurrence = {"task": task, "scheduled_for": slot_at.isoformat(timespec="minutes")}
                if task["trading_day_only"] and not self._is_trading_day(task, current):
                    occurrence["status"] = "skipped"
                    occurrence["message"] = "非交易日"
                else:
                    run = runs_by_slot.get(occurrence["scheduled_for"])
                    if run is not None:
                        occurrence["status"] = run["status"]
                        occurrence["message"] = run.get("message")
                    elif slot_at < datetime.now():
                        occurrence["status"] = "missed"
                    else:
                        occurrence["status"] = "scheduled"
                occurrences.append(occurrence)
            current += timedelta(days=1)
        occurrences.sort(key=lambda item: (item["scheduled_for"], item["task"]["id"]))
        return {
            "start": start.isoformat(),
            "end": end.isoformat(),
            "generated_at": now.isoformat(timespec="seconds"),
            "occurrences": occurrences,
        }

    # ------------------------------------------------------------------
    # Execution
    # ------------------------------------------------------------------
    def run_due(self, now: Optional[datetime] = None) -> List[Dict[str, Any]]:
        """Execute fixed slots in the current minute and due interval tasks."""
        current = now or datetime.now(MARKET_TZ)
        # Storage uses naive local datetimes; normalize aware "now" before
        # comparing with the naive slot so the subtraction cannot fail.
        if current.tzinfo is not None:
            current = current.replace(tzinfo=None)
        results: List[Dict[str, Any]] = []
        for task in self.list_tasks(enabled_only=True):
            if task.get("schedule_mode") == "interval":
                interval_minutes = int(task.get("interval_minutes") or 0)
                due_at = _parse_iso_naive(task.get("next_run_at"))
                if interval_minutes <= 0:
                    continue
                if due_at is None:
                    self.db.set_scheduled_task_next_run(
                        task["id"],
                        current + timedelta(minutes=interval_minutes),
                    )
                    continue
                if due_at > current:
                    continue
                results.append(
                    self.execute(task, trigger_source="schedule", scheduled_for=due_at)
                )
                # Never backfill missed intervals: schedule the next slot from now.
                self.db.set_scheduled_task_next_run(
                    task["id"],
                    current + timedelta(minutes=interval_minutes),
                )
                continue
            if current.weekday() not in task["weekdays"]:
                continue
            slot_time = _parse_time(task["time_of_day"])
            slot_at = datetime.combine(current.date(), slot_time)
            if not (0 <= (current - slot_at).total_seconds() <= 120):
                continue
            results.append(self.execute(task, trigger_source="schedule", scheduled_for=slot_at))
        return results

    def execute(
        self,
        task: Dict[str, Any],
        *,
        trigger_source: str = "manual",
        scheduled_for: Optional[datetime] = None,
    ) -> Dict[str, Any]:
        task_id = int(task["id"])
        slot_timespec = "seconds" if task.get("schedule_mode") == "interval" else "minutes"
        slot_key = (
            f"{task_id}:{scheduled_for.isoformat(timespec=slot_timespec)}"
            if scheduled_for is not None
            else None
        )
        payload = task.get("payload") or {}
        background_agent = task.get("task_type") in AGENT_TASK_TYPES
        background_monitor = task.get("task_type") == "monitor_plan"
        queue_task_id = (
            f"scheduled-task-{task_id}-run-{uuid.uuid4().hex[:8]}"
            if background_agent or background_monitor
            else None
        )
        initial_summary: Dict[str, Any] = {"task_type": task.get("task_type")}
        if background_agent:
            initial_summary["budget"] = {
                "timeout_seconds": payload.get("timeout_seconds", AGENT_TIMEOUT_SECONDS_DEFAULT),
                "max_steps": payload.get("max_steps", AGENT_MAX_STEPS_DEFAULT),
            }
        if task.get("task_type") == "monitor_plan":
            run_id, claim_reason = self.db.claim_scheduled_task_run(
                task_id=task_id,
                trigger_source=trigger_source,
                status="running",
                scheduled_for=scheduled_for,
                slot_key=slot_key,
                task_queue_id=queue_task_id,
                summary=initial_summary,
                active_stale_before=datetime.now() - timedelta(
                    minutes=MONITOR_PLAN_ACTIVE_RUN_STALE_MINUTES
                ),
            )
            if run_id is None:
                message = (
                    "上一次监控仍在执行中，跳过本次"
                    if claim_reason == "already_running"
                    else "该时点已执行过"
                )
                return {"task_id": task_id, "status": "skipped", "message": message}
        else:
            run_id = self.db.save_scheduled_task_run(
                task_id=task_id,
                trigger_source=trigger_source,
                status="running",
                scheduled_for=scheduled_for,
                slot_key=slot_key,
                task_queue_id=queue_task_id,
                summary=initial_summary,
            )
            if run_id is None:
                return {"task_id": task_id, "status": "skipped", "message": "该时点已执行过"}

        if task["trading_day_only"] and not self._is_trading_day(task, scheduled_for.date() if scheduled_for else None):
            status, message = "skipped", "非交易日，跳过执行"
            self.db.finish_scheduled_task_run(run_id, status=status, message=message)
            self.db.update_scheduled_task_state(task_id, status=status, message=message)
            return {"task_id": task_id, "run_id": run_id, "status": status, "message": message}

        if background_agent:
            try:
                message = self._submit_agent_background(
                    task,
                    run_id=run_id,
                    queue_task_id=str(queue_task_id),
                    budget=initial_summary["budget"],
                )
            except Exception as exc:
                status = "failed"
                message = str(exc)
                logger.warning("[ScheduledTask] agent task %s submit failed: %s", task_id, exc, exc_info=True)
                self.db.finish_scheduled_task_run(run_id, status=status, message=message)
                self.db.update_scheduled_task_state(task_id, status=status, message=message)
                return {"task_id": task_id, "run_id": run_id, "status": status, "message": message}
            return {
                "task_id": task_id,
                "run_id": run_id,
                "task_queue_id": queue_task_id,
                "status": "submitted",
                "message": message,
            }

        if background_monitor:
            try:
                message = self._submit_monitor_plan_background(
                    task,
                    run_id=run_id,
                    queue_task_id=str(queue_task_id),
                )
            except Exception as exc:
                status = "failed"
                message = str(exc)
                logger.warning(
                    "[ScheduledTask] monitor plan %s submit failed: %s",
                    task_id,
                    exc,
                    exc_info=True,
                )
                self.db.finish_scheduled_task_run(run_id, status=status, message=message)
                self.db.update_scheduled_task_state(task_id, status=status, message=message)
                return {"task_id": task_id, "run_id": run_id, "status": status, "message": message}
            return {
                "task_id": task_id,
                "run_id": run_id,
                "task_queue_id": queue_task_id,
                "status": "submitted",
                "message": message,
            }

        status = "success"
        message = ""
        summary: Optional[Dict[str, Any]] = None
        try:
            if task.get("task_type") == "monitor_plan":
                status, message, summary = self._evaluate_monitor_plan(task)
            else:
                status, message = self._dispatch(task)
        except Exception as exc:  # pragma: no cover - defensive branch
            status = "failed"
            message = str(exc)
            logger.warning("[ScheduledTask] task %s failed: %s", task_id, exc, exc_info=True)

        self.db.finish_scheduled_task_run(run_id, status=status, message=message, summary=summary)
        self.db.update_scheduled_task_state(task_id, status=status, message=message)
        return {"task_id": task_id, "run_id": run_id, "status": status, "message": message}

    def _submit_agent_background(
        self,
        task: Dict[str, Any],
        *,
        run_id: int,
        queue_task_id: str,
        budget: Dict[str, Any],
    ) -> str:
        """Submit an Agent scheduled task to the shared background queue."""
        from src.services.task_queue import get_task_queue

        task_id = int(task["id"])
        task_name = str(task.get("name") or f"#{task_id}")
        submitted_message = f"定时任务「{task_name}」已提交后台执行"
        # Write the visible "submitted" state before the worker can finish.
        self.db.update_scheduled_task_state(task_id, status="submitted", message=submitted_message)

        def run_agent() -> Dict[str, Any]:
            started = time_module.monotonic()
            try:
                status, message, summary = self._run_agent_task(task)
            except Exception as exc:
                status, message = "failed", str(exc)
                summary = {"error": str(exc)[:500]}
                logger.warning(
                    "[ScheduledTask] agent task %s failed in background: %s",
                    task_id,
                    exc,
                    exc_info=True,
                )
            merged_summary = {
                "task_type": task.get("task_type"),
                "budget": budget,
                **summary,
                "duration_ms": int((time_module.monotonic() - started) * 1000),
            }
            self.db.finish_scheduled_task_run(
                run_id,
                status=status,
                message=message,
                summary=merged_summary,
            )
            self.db.update_scheduled_task_state(task_id, status=status, message=message)
            return {
                "task_id": task_id,
                "run_id": run_id,
                "status": status,
                "message": message,
            }

        queued = get_task_queue().submit_background_task(
            run_agent,
            stock_code=f"scheduled_agent:{task_id}",
            stock_name=task_name[:120],
            report_type=f"scheduled_{task.get('task_type')}",
            message=submitted_message,
            task_id=queue_task_id,
        )
        return f"{submitted_message}（{queued.task_id}）"

    def _submit_monitor_plan_background(
        self,
        task: Dict[str, Any],
        *,
        run_id: int,
        queue_task_id: str,
    ) -> str:
        """Submit a monitor plan to the shared queue to isolate slow data sources."""
        from src.services.task_queue import get_task_queue

        task_id = int(task["id"])
        task_name = str(task.get("name") or f"#{task_id}")
        submitted_message = f"监控计划「{task_name}」已提交后台执行"
        self.db.update_scheduled_task_state(task_id, status="submitted", message=submitted_message)

        def run_monitor_plan() -> Dict[str, Any]:
            started = time_module.monotonic()
            try:
                status, message, summary = self._evaluate_monitor_plan(task)
            except Exception as exc:
                status, message = "failed", str(exc)
                summary = {
                    "monitor_plan": {
                        "conditions": 0,
                        "evaluated": 0,
                        "usable": 0,
                        "skipped": 0,
                        "degraded": 0,
                        "failed": 0,
                        "timeouts": 0,
                        "failed_conditions": 0,
                        "triggered": 0,
                        "suppressed": 0,
                        "status_reason": str(exc)[:300],
                    }
                }
                logger.warning(
                    "[ScheduledTask] monitor plan %s failed in background: %s",
                    task_id,
                    exc,
                    exc_info=True,
                )
            merged_summary = {
                "task_type": task.get("task_type"),
                **summary,
                "duration_ms": int((time_module.monotonic() - started) * 1000),
            }
            self.db.finish_scheduled_task_run(
                run_id,
                status=status,
                message=message,
                summary=merged_summary,
            )
            self.db.update_scheduled_task_state(task_id, status=status, message=message)
            return {
                "task_id": task_id,
                "run_id": run_id,
                "status": status,
                "message": message,
            }

        queued = get_task_queue().submit_background_task(
            run_monitor_plan,
            stock_code=f"scheduled_monitor:{task_id}",
            stock_name=task_name[:120],
            report_type="scheduled_monitor_plan",
            message=submitted_message,
            task_id=queue_task_id,
        )
        return f"{submitted_message}（{queued.task_id}）"

    def _is_trading_day(self, task: Dict[str, Any], day: Optional[date]) -> bool:
        from src.services.proactive_market_guard import is_trading_day

        market = _market_for_task(task["task_type"], task.get("payload") or {})
        if day is not None:
            check_at = datetime.combine(day, time(hour=10, minute=0), tzinfo=MARKET_TZ)
        else:
            check_at = None
        return is_trading_day(market, check_at)

    def _dispatch(self, task: Dict[str, Any]) -> tuple[str, str]:
        from src.services import site_task_submitter as submitter

        task_type = task["task_type"]
        payload = task.get("payload") or {}
        if task_type == "stock_analysis":
            codes = payload.get("stocks") or list(getattr(self.config, "stock_list", []) or [])
            if not codes:
                return "failed", "没有可分析的股票：请配置任务股票或自选股"
            if str(payload.get("mode") or "standard") == "quick":
                from src.services.quick_analysis_service import QuickAnalysisService

                summary = QuickAnalysisService(self.config).analyze(
                    codes,
                    notify=bool(payload.get("notify", False)),
                )
                return "success", summary[:4000]
            submitted = 0
            for code in codes:
                try:
                    submitter.submit_stock_analysis(
                        str(code),
                        report_type=str(payload.get("report_type") or "detailed"),
                        force_refresh=bool(payload.get("force_refresh", False)),
                    )
                    submitted += 1
                except Exception as exc:
                    logger.warning("[ScheduledTask] submit %s failed: %s", code, exc)
            if submitted == 0:
                return "failed", "个股分析任务提交失败"
            return "submitted", f"已提交 {submitted} 个个股分析任务"
        if task_type == "market_review":
            submitter.submit_market_review(
                send_notification=bool(payload.get("notify", False)),
                region=str(payload.get("region") or "cn"),
                config=self.config,
            )
            return "submitted", "大盘复盘任务已提交"
        if task_type == "screening":
            result = submitter.submit_screening(
                str(payload.get("strategy") or "capital_heat"),
                str(payload.get("market") or "cn"),
                int(payload.get("max_results") or 20),
                config=self.config,
            )
            task_id = result.get("task_id") if isinstance(result, dict) else None
            return "submitted", f"选股任务已提交{f'（{task_id}）' if task_id else ''}"
        if task_type == "data_refresh":
            from src.services.proactive_data_refresh_service import ProactiveDataRefreshService
            from src.services.task_queue import get_task_queue

            strategy = str(payload.get("strategy") or "capital_heat")
            market = str(payload.get("market") or "cn")
            max_results = int(payload.get("max_results") or 20)
            refresh = ProactiveDataRefreshService(self.config, db=self.db)

            def run_refresh() -> Optional[Dict[str, Any]]:
                return refresh.run(
                    slot=f"manual:{task['id']}",
                    force=True,
                    strategy=strategy,
                    market=market,
                    max_results=max_results,
                )

            queued = get_task_queue().submit_background_task(
                run_refresh,
                stock_code="data_refresh",
                stock_name=f"{strategy} / {market}",
                report_type="data_refresh",
                message="数据刷新任务已提交",
            )
            return "submitted", f"数据刷新任务已提交（{queued.task_id}）"
        if task_type == "paper_auto_trade":
            from src.services.paper_service import PaperService

            result = PaperService(self.db).auto_trade_once(
                lookback_days=int(payload.get("lookback_days") or 7),
            )
            if result.get("status") == "account_not_found":
                return "failed", "模拟盘账户不存在或已归档"
            unavailable = int(result.get("unavailable") or 0)
            deferred = int(result.get("deferred") or 0)
            errors = int(result.get("errors") or 0)
            message = (
                f"模拟盘自动交易：处理 {int(result.get('processed') or 0)} 条，"
                f"跳过 {int(result.get('skipped') or 0)} 条，"
                f"缺行情 {unavailable} 条，顺延 {deferred} 条，错误 {errors} 条"
            )
            if unavailable or deferred or errors:
                # Keep the run visibly failed so the next scheduled occurrence
                # retries; signals whose bar was missing or that ran out of the
                # pass budget are not consumed.
                return "failed", message
            return "success", message
        if task_type == "backtest":
            submitter.submit_backtest(
                code=payload.get("code"),
                force=bool(payload.get("force", False)),
                limit=int(payload.get("limit") or 200),
            )
            return "submitted", "回测任务已提交"
        if task_type == "agent_task":
            return self._dispatch_agent_task(task)
        if task_type == "monitor_plan":
            status, message, _ = self._evaluate_monitor_plan(task)
            return status, message
        return self._dispatch_agent_prompt(task)

    def _evaluate_monitor_plan(self, task: Dict[str, Any]) -> tuple[str, str, Dict[str, Any]]:
        from src.services.monitor_plan_service import MonitorPlanService

        return MonitorPlanService(
            config=self.config,
            db=self.db,
            notifier=self.notifier,
        ).evaluate_task(task)

    @staticmethod
    def _apply_agent_budget(executor: Any, payload: Dict[str, Any]) -> Dict[str, int]:
        budget = {
            "timeout_seconds": int(
                payload.get("timeout_seconds") or AGENT_TIMEOUT_SECONDS_DEFAULT
            ),
            "max_steps": int(payload.get("max_steps") or AGENT_MAX_STEPS_DEFAULT),
        }
        try:
            if hasattr(executor, "timeout_seconds"):
                executor.timeout_seconds = budget["timeout_seconds"]
            if hasattr(executor, "max_steps"):
                executor.max_steps = budget["max_steps"]
        except Exception as exc:  # pragma: no cover - defensive for custom executors
            logger.debug("[ScheduledTask] apply agent budget failed: %s", exc)
        return budget

    @staticmethod
    def _agent_result_summary(result: Any) -> Dict[str, Any]:
        tool_calls = getattr(result, "tool_calls_log", None) or []
        tools: List[str] = []
        if isinstance(tool_calls, (list, tuple)):
            for entry in tool_calls[:20]:
                if isinstance(entry, dict):
                    name = str(entry.get("tool") or entry.get("name") or "").strip()
                    if name:
                        tools.append(name)
        summary: Dict[str, Any] = {
            "tool_calls": len(tool_calls) if isinstance(tool_calls, (list, tuple)) else 0,
            "tools": tools,
        }
        for key in ("model", "provider", "backend", "error_code"):
            value = getattr(result, key, None)
            if value:
                summary[key] = str(value)
        for key in ("total_steps", "total_tokens"):
            value = getattr(result, key, None)
            if isinstance(value, int) and not isinstance(value, bool):
                summary[key] = value
        return summary

    def _run_agent_task(self, task: Dict[str, Any]) -> tuple[str, str, Dict[str, Any]]:
        if task.get("task_type") == "agent_task":
            return self._execute_agent_task(task)
        return self._execute_agent_prompt(task)

    def _dispatch_agent_prompt(self, task: Dict[str, Any]) -> tuple[str, str]:
        status, message, _ = self._execute_agent_prompt(task)
        return status, message

    def _execute_agent_prompt(self, task: Dict[str, Any]) -> tuple[str, str, Dict[str, Any]]:
        payload = task.get("payload") or {}
        prompt = str(payload.get("prompt") or "").strip()
        from src.agent.factory import build_general_chat_executor

        # Scheduled prompts use the general single Agent on purpose: the
        # multi-agent pipeline can take minutes and is meant for interactive
        # stock analysis, not background instructions.
        executor = build_general_chat_executor(self.config)
        budget = self._apply_agent_budget(executor, payload)
        result = executor.chat(message=prompt, session_id=f"scheduled:{task['id']}")
        summary = {"budget": budget, **self._agent_result_summary(result)}
        if getattr(result, "success", True) is False:
            return "failed", str(getattr(result, "error", "") or "助手任务执行失败"), summary
        content = str(getattr(result, "content", "") or "").strip()
        if not content:
            return "success", "助手任务已执行，但没有返回内容", summary
        return "success", content[:4000], summary

    @staticmethod
    def _build_agent_task_prompt(task: Dict[str, Any]) -> str:
        payload = task.get("payload") or {}
        template = str(payload.get("template") or "custom").strip().lower()
        autonomy = str(payload.get("autonomy") or "advisory").strip().lower()
        extra = str(payload.get("prompt") or "").strip()
        now_text = datetime.now(MARKET_TZ).strftime("%Y-%m-%d %H:%M")
        if template == "paper_review":
            lookback_days = int(payload.get("lookback_days") or 7)
            if autonomy == "auto_paper":
                action_rule = (
                    "如果存在近期有效且明确的买卖信号，并符合当前风险约束，"
                    "可以调用 run_paper_auto_trade 触发一次模拟盘自动交易；"
                    "没有合适信号或不确定时不要调用，并说明原因。"
                )
            else:
                action_rule = (
                    "本次只做分析与提醒，不要调用任何交易、修改持仓、告警或配置的工具。"
                )
            prompt = (
                f"当前时间：{now_text}。\n"
                "请对模拟盘做一次周期评估：先使用工具读取模拟盘账户/持仓/近期有效信号"
                f"（回看 {lookback_days} 天）与相关风险信息，再归纳当前仓位、风险点和候选动作。\n"
                f"{action_rule}\n"
                "请用 Markdown 输出：一句话结论、关键依据、风险提示、建议/执行结果。"
                "必须基于工具读取到的真实数据，不要编造。"
            )
        elif template == "reminder_digest":
            prompt = (
                f"当前时间：{now_text}。\n"
                "请生成一条主动提醒摘要：使用工具检查当前持仓、自选股、近期有效信号、"
                "告警与最近的相关市场/事件信息，归纳真正需要用户关注的变化。\n"
                "如果没有重要变化，用一句话说明无需操作。\n"
                "请用 Markdown 输出：一句话结论，然后最多 5 条要点；"
                "只做提醒，不要调用任何交易、修改持仓、告警、配置或定时任务的工具。"
                "必须基于工具读取到的真实数据，不要编造。"
            )
        else:
            prompt = extra
        if extra and template != "custom":
            prompt = f"{prompt}\n\n附加要求：{extra}"
        return prompt

    def _dispatch_agent_task(self, task: Dict[str, Any]) -> tuple[str, str]:
        status, message, _ = self._execute_agent_task(task)
        return status, message

    def _execute_agent_task(self, task: Dict[str, Any]) -> tuple[str, str, Dict[str, Any]]:
        payload = task.get("payload") or {}
        prompt = self._build_agent_task_prompt(task)
        if not prompt:
            return "failed", "助手任务缺少可执行指令", {}
        from src.agent.factory import build_general_chat_executor, get_tool_registry

        registry = get_tool_registry()
        read_only_tools = tuple(
            tool.name
            for tool in registry.list_tools()
            if tool.policy.read_only is True
        )
        if payload.get("template") == "paper_review" and payload.get("autonomy") == "auto_paper":
            allowed_tools = read_only_tools + ("run_paper_auto_trade",)
        else:
            allowed_tools = read_only_tools
        executor = build_general_chat_executor(self.config)
        budget = self._apply_agent_budget(executor, payload)
        result = executor.chat(
            message=prompt,
            session_id=f"scheduled:{task['id']}",
            tool_allowlist=allowed_tools,
        )
        summary = {"budget": budget, **self._agent_result_summary(result)}
        if getattr(result, "success", True) is False:
            return "failed", str(getattr(result, "error", "") or "助手任务执行失败"), summary
        content = str(getattr(result, "content", "") or "").strip()
        if not content:
            return "success", "助手任务已执行，但没有返回内容", summary

        message_id: Optional[int] = None
        if bool(payload.get("inbox", True)):
            message_id = self.db.save_proactive_message(
                "scheduled",
                str(task.get("name") or "定时任务"),
                content,
            )
            summary["inbox_message_id"] = message_id
        if bool(payload.get("notify", False)):
            try:
                from src.services.proactive_notifications import (
                    in_quiet_hours,
                    send_proactive_message,
                )

                if not in_quiet_hours(self.config):
                    if self.notifier is None:
                        from src.notification import NotificationService

                        self.notifier = NotificationService()
                    send_proactive_message(
                        self.notifier,
                        self.config,
                        content,
                        severity="info",
                        dedup_key=(
                            f"scheduled-task:{task['id']}:"
                            f"{datetime.now(MARKET_TZ):%Y%m%d%H%M}"
                        ),
                        cooldown_key=f"scheduled_task_{task['id']}",
                        item_id=message_id,
                    )
            except Exception as exc:
                logger.warning(
                    "[ScheduledTask] task %s push notification failed: %s",
                    task.get("id"),
                    exc,
                )
        return "success", content[:4000], summary
