# -*- coding: utf-8 -*-
"""Natural-language monitor plans executed by recurring scheduled tasks."""

from __future__ import annotations

import hashlib
import json
import logging
import re
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any, Callable, Dict, List, Optional, Tuple

from data_provider.base import normalize_stock_code
from src.config import Config, get_config
from src.services.alert_service import (
    AlertService,
    AlertServiceError,
    SUPPORTED_SEVERITIES,
    SYMBOL_ALERT_TYPES,
    normalize_alert_parameters,
)
from src.services.portfolio_alerts import normalize_batch_target_scope_target
from src.storage import DatabaseManager

logger = logging.getLogger(__name__)

MONITOR_TARGET_SCOPES = ("single_symbol", "watchlist", "portfolio_holdings")
MONITOR_MATCH_MODES = ("any", "all")
MONITOR_MAX_CONDITIONS = 6
MONITOR_DEFAULT_COOLDOWN_MINUTES = 240
MONITOR_MIN_COOLDOWN_MINUTES = 1
MONITOR_MAX_COOLDOWN_MINUTES = 7 * 24 * 60
MONITOR_EVALUATION_BUDGET_SECONDS = 60.0

_ALERT_TYPE_LABELS = {
    "price_cross": "价格触发",
    "price_change_percent": "涨跌幅触发",
    "volume_spike": "成交量异动",
    "ma_price_cross": "均线触发",
    "rsi_threshold": "RSI 触发",
    "macd_cross": "MACD 触发",
    "kdj_cross": "KDJ 触发",
    "cci_threshold": "CCI 触发",
    "event_dragon_tiger": "龙虎榜事件",
    "event_capital_flow": "资金流事件",
    "event_announcement": "公告事件",
}
_SEVERITY_ORDER = {"info": 0, "warning": 1, "critical": 2}


class MonitorPlanValidationError(ValueError):
    """Raised when a monitor plan payload is missing or malformed."""


def _fmt_num(value: Any) -> str:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return str(value)
    if number.is_integer():
        return str(int(number))
    return f"{number:g}"


def _fmt_money(value: Any) -> str:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return str(value)
    if abs(number) >= 100_000_000:
        return f"{_fmt_num(number / 100_000_000)} 亿"
    if abs(number) >= 10_000:
        return f"{_fmt_num(number / 10_000)} 万"
    return _fmt_num(number)


def describe_monitor_condition(alert_type: str, parameters: Dict[str, Any]) -> str:
    """Return a compact Chinese description for one normalized condition."""
    params = parameters or {}
    if alert_type == "price_cross":
        verb = "达到或高于" if params.get("direction") == "above" else "跌至或低于"
        return f"价格{verb} {_fmt_num(params.get('price'))}"
    if alert_type == "price_change_percent":
        direction = "涨幅" if params.get("direction") == "up" else "跌幅"
        return f"{direction}达到 {_fmt_num(params.get('change_pct'))}%"
    if alert_type == "volume_spike":
        return f"成交量放大 {_fmt_num(params.get('multiplier'))} 倍"
    trigger_mode = str(params.get("trigger_mode") or "cross").strip().lower()
    mode_label = "状态判断" if trigger_mode == "state" else "穿越触发"
    if alert_type == "ma_price_cross":
        if trigger_mode == "state":
            verb = "高于或等于" if params.get("direction") == "above" else "低于或等于"
            return f"收盘价{verb} MA{_fmt_num(params.get('window'))}（{mode_label}）"
        verb = "上穿" if params.get("direction") == "above" else "下穿"
        return f"收盘价{verb} MA{_fmt_num(params.get('window'))}（{mode_label}）"
    if alert_type == "rsi_threshold":
        if trigger_mode == "state":
            verb = "高于或等于" if params.get("direction") == "above" else "低于或等于"
        else:
            verb = "上穿" if params.get("direction") == "above" else "下穿"
        return (
            f"RSI({_fmt_num(params.get('period'))}) {verb} "
            f"{_fmt_num(params.get('threshold'))}（{mode_label}）"
        )
    if alert_type == "macd_cross":
        label = "金叉" if params.get("direction") == "bullish_cross" else "死叉"
        return f"MACD {label}（{mode_label}）"
    if alert_type == "kdj_cross":
        label = "金叉" if params.get("direction") == "bullish_cross" else "死叉"
        return f"KDJ {label}（{mode_label}）"
    if alert_type == "cci_threshold":
        if trigger_mode == "state":
            verb = "高于或等于" if params.get("direction") == "above" else "低于或等于"
        else:
            verb = "上穿" if params.get("direction") == "above" else "下穿"
        return (
            f"CCI({_fmt_num(params.get('period'))}) {verb} "
            f"{_fmt_num(params.get('threshold'))}（{mode_label}）"
        )
    if alert_type == "event_dragon_tiger":
        return f"近期龙虎榜上榜 ≥ {_fmt_num(params.get('min_recent_count'))} 次"
    if alert_type == "event_capital_flow":
        return f"主力资金净流入绝对值 ≥ {_fmt_money(params.get('min_abs_inflow'))}"
    if alert_type == "event_announcement":
        return f"近期重要公告/事件 ≥ {_fmt_num(params.get('min_count'))} 条"
    return str(_ALERT_TYPE_LABELS.get(alert_type, alert_type))


def _bool_value(value: Any, field: str) -> bool:
    if isinstance(value, bool):
        return value
    if value is None:
        return False
    if isinstance(value, str):
        lowered = value.strip().lower()
        if lowered in {"true", "1", "yes", "on"}:
            return True
        if lowered in {"false", "0", "no", "off", ""}:
            return False
    if isinstance(value, (int, float)):
        return bool(value)
    raise MonitorPlanValidationError(f"{field} 必须是布尔值")


def normalize_monitor_plan_payload(payload: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """Validate and normalize a ``monitor_plan`` scheduled-task payload."""
    data = payload if isinstance(payload, dict) else {}

    target_scope = str(data.get("target_scope") or "single_symbol").strip().lower()
    if target_scope not in MONITOR_TARGET_SCOPES:
        raise MonitorPlanValidationError(
            "target_scope 只支持 single_symbol / watchlist / portfolio_holdings"
        )

    raw_target = str(data.get("target") or "").strip()
    if target_scope == "single_symbol":
        target = normalize_stock_code(raw_target)
        if not target:
            raise MonitorPlanValidationError("single_symbol 监控计划必须提供 target 股票代码")
        if len(target) > 64:
            raise MonitorPlanValidationError("target 过长（最多 64 字符）")
    elif target_scope == "watchlist":
        try:
            target = normalize_batch_target_scope_target(target_scope, raw_target)
        except ValueError as exc:
            raise MonitorPlanValidationError(str(exc)) from exc
    else:
        try:
            target = normalize_batch_target_scope_target(target_scope, raw_target or "all")
        except ValueError as exc:
            raise MonitorPlanValidationError(str(exc)) from exc

    raw_conditions = data.get("conditions")
    if not isinstance(raw_conditions, list) or not raw_conditions:
        raise MonitorPlanValidationError("conditions 必须是非空数组")
    if len(raw_conditions) > MONITOR_MAX_CONDITIONS:
        raise MonitorPlanValidationError(f"conditions 最多支持 {MONITOR_MAX_CONDITIONS} 个条件")

    conditions: List[Dict[str, Any]] = []
    for index, item in enumerate(raw_conditions, start=1):
        if not isinstance(item, dict):
            raise MonitorPlanValidationError(f"conditions[{index}] 必须是对象")
        alert_type = str(item.get("alert_type") or "").strip().lower()
        if alert_type not in SYMBOL_ALERT_TYPES:
            raise MonitorPlanValidationError(
                f"conditions[{index}].alert_type 不支持: {alert_type or '<empty>'}"
            )
        raw_params = item.get("parameters")
        if raw_params is None:
            raw_params = {}
        if not isinstance(raw_params, dict):
            raise MonitorPlanValidationError(f"conditions[{index}].parameters 必须是对象")
        try:
            parameters = normalize_alert_parameters(alert_type, raw_params)
        except (AlertServiceError, ValueError) as exc:
            raise MonitorPlanValidationError(f"conditions[{index}]: {exc}") from exc
        severity = str(item.get("severity") or "warning").strip().lower()
        if severity not in SUPPORTED_SEVERITIES:
            raise MonitorPlanValidationError(
                f"conditions[{index}].severity 不支持: {severity}"
            )
        conditions.append({
            "alert_type": alert_type,
            "parameters": parameters,
            "severity": severity,
        })

    match_mode = str(data.get("match_mode") or "any").strip().lower()
    if match_mode not in MONITOR_MATCH_MODES:
        raise MonitorPlanValidationError("match_mode 只支持 any / all")

    try:
        cooldown_minutes = int(data.get("cooldown_minutes", MONITOR_DEFAULT_COOLDOWN_MINUTES))
    except (TypeError, ValueError):
        raise MonitorPlanValidationError("cooldown_minutes 必须是整数") from None
    if not MONITOR_MIN_COOLDOWN_MINUTES <= cooldown_minutes <= MONITOR_MAX_COOLDOWN_MINUTES:
        raise MonitorPlanValidationError(
            f"cooldown_minutes 必须在 {MONITOR_MIN_COOLDOWN_MINUTES}-{MONITOR_MAX_COOLDOWN_MINUTES} 之间"
        )

    notify = _bool_value(data.get("notify", True), "notify")
    inbox = _bool_value(data.get("inbox", True), "inbox")
    if not notify and not inbox:
        raise MonitorPlanValidationError("inbox 与 notify 至少开启一个，否则命中后无法提醒用户")

    description = str(data.get("description") or "").strip()
    if len(description) > 300:
        description = description[:300]

    return {
        "description": description,
        "target_scope": target_scope,
        "target": target,
        "conditions": conditions,
        "match_mode": match_mode,
        "cooldown_minutes": cooldown_minutes,
        "notify": notify,
        "inbox": inbox,
    }


def _condition_key(index: int, condition: Dict[str, Any]) -> str:
    canonical = json.dumps(condition.get("parameters") or {}, ensure_ascii=False, sort_keys=True)
    digest = hashlib.sha1(canonical.encode("utf-8")).hexdigest()[:12]
    return f"{index + 1}:{condition.get('alert_type')}:{digest}"


def _all_condition_key(condition_keys: List[str]) -> str:
    digest = hashlib.sha1("|".join(condition_keys).encode("utf-8")).hexdigest()[:16]
    return f"all:{digest}"


def _highest_severity(severities: List[str]) -> str:
    return max(severities or ["info"], key=lambda item: _SEVERITY_ORDER.get(item, 0))


def _format_result_value(value: Any) -> Optional[str]:
    if value is None:
        return None
    return _fmt_num(value)


def _scope_label(scope: str) -> str:
    return {
        "single_symbol": "单只股票",
        "watchlist": "自选股",
        "portfolio_holdings": "持仓股",
    }.get(scope, scope)


def _humanize_reason(message: str) -> str:
    text = str(message or "").strip()
    lowered = text.lower()
    if "timed out" in lowered or "timeout" in lowered:
        return "评估超时"
    if "no targets were evaluated" in lowered:
        return "没有可监控目标"
    if "no portfolio holdings targets" in lowered:
        return "当前没有持仓目标"
    if "no watchlist" in lowered:
        return "当前自选股为空"
    if lowered == "no realtime quote available":
        return "实时行情不可用"
    if lowered == "no valid realtime price available":
        return "实时价格不可用"
    if lowered == "no daily indicator data available":
        return "技术指标日线数据不可用"
    if lowered == "no daily volume data available":
        return "成交量日线数据不可用"
    if "market is not a trading day" in lowered:
        return "非交易日，跳过"
    if "alert evaluation executor overloaded" in lowered:
        return "告警评估队列繁忙，请稍后重试"
    if "over soft cap" in lowered:
        match = re.search(r"skipped\s+(\d+)\s+targets", lowered)
        if match:
            return (
                f"监控目标超过单次评估上限，{match.group(1)} 个目标未评估"
                "（可通过 ALERT_EXPANDED_TARGET_LIMIT 调整）"
            )
        return "监控目标超过单次评估上限，超出部分未评估"
    return text


@dataclass
class _ConditionRun:
    condition_key: str
    condition: Dict[str, Any]
    condition_summary: str
    items: List[Dict[str, Any]] = field(default_factory=list)
    outcome: str = "ok"
    evaluated: int = 0
    usable: int = 0
    skipped: int = 0
    degraded: int = 0
    failed: int = 0
    timeouts: int = 0
    overflow_targets: int = 0
    detail: str = ""
    targets: List[str] = field(default_factory=list)
    targets_known: bool = False


@dataclass
class _EvaluationCollection:
    items: List[Dict[str, Any]] = field(default_factory=list)
    runs: List[_ConditionRun] = field(default_factory=list)
    evaluated_targets: int = 0
    usable_targets: int = 0
    skipped_targets: int = 0
    degraded_targets: int = 0
    failed_targets: int = 0
    timeouts: int = 0
    overflow_targets: int = 0
    skipped_conditions: int = 0
    degraded_conditions: int = 0
    failed_conditions: int = 0
    details: List[str] = field(default_factory=list)

    @property
    def has_issues(self) -> bool:
        return bool(
            self.skipped_targets
            or self.degraded_targets
            or self.failed_targets
            or self.skipped_conditions
            or self.degraded_conditions
            or self.failed_conditions
            or self.overflow_targets
        )

    @property
    def reason_text(self) -> str:
        if self.details:
            return "；".join(self.details[:2])[:300]
        parts: List[str] = []
        if self.timeouts:
            parts.append(f"超时 {self.timeouts} 个")
        if self.overflow_targets:
            parts.append(f"目标超限未评估 {self.overflow_targets} 个")
        if self.skipped_targets:
            parts.append(f"跳过 {self.skipped_targets} 个目标")
        if self.degraded_targets:
            parts.append(f"降级 {self.degraded_targets} 个目标")
        if self.failed_targets:
            parts.append(f"失败 {self.failed_targets} 个目标")
        if not self.usable_targets:
            if self.skipped_conditions:
                parts.append(f"跳过 {self.skipped_conditions} 个条件")
            if self.degraded_conditions:
                parts.append(f"降级 {self.degraded_conditions} 个条件")
            if self.failed_conditions:
                parts.append(f"失败 {self.failed_conditions} 个条件")
        return "；".join(parts)[:300]


class MonitorPlanService:
    """Evaluate one ``monitor_plan`` scheduled task and deliver its hits."""

    def __init__(
        self,
        config: Optional[Config] = None,
        db: Optional[DatabaseManager] = None,
        notifier: Optional[Any] = None,
        alert_service: Optional[AlertService] = None,
        now_provider: Optional[Callable[[], datetime]] = None,
        evaluation_budget_seconds: Optional[float] = None,
    ) -> None:
        self.config = config or get_config()
        self.db = db or DatabaseManager.get_instance()
        self.notifier = notifier
        self.alert_service = alert_service or AlertService(self.db)
        self.now_provider = now_provider or datetime.now
        budget = (
            MONITOR_EVALUATION_BUDGET_SECONDS
            if evaluation_budget_seconds is None
            else float(evaluation_budget_seconds)
        )
        self.evaluation_budget_seconds = max(0.0, budget)

    def _now(self) -> datetime:
        current = self.now_provider()
        if current.tzinfo is not None:
            current = current.replace(tzinfo=None)
        return current

    def _evaluate_condition(
        self,
        task: Dict[str, Any],
        payload: Dict[str, Any],
        index: int,
        condition: Dict[str, Any],
        *,
        shared_cache: Optional[Dict[str, Any]] = None,
        timeout_seconds: Optional[float] = None,
    ) -> _ConditionRun:
        alert_type = str(condition["alert_type"])
        condition_summary = describe_monitor_condition(alert_type, condition["parameters"])
        condition_key = _condition_key(index, condition)
        run = _ConditionRun(
            condition_key=condition_key,
            condition=condition,
            condition_summary=condition_summary,
        )
        rule_payload = {
            "name": f"{str(task.get('name') or '监控计划')[:48]} · {condition_summary}",
            "target_scope": payload["target_scope"],
            "target": payload["target"],
            "alert_type": alert_type,
            "parameters": condition["parameters"],
            "severity": condition.get("severity") or "warning",
            "enabled": True,
        }
        try:
            evaluation = self.alert_service.evaluate_definition(
                rule_payload,
                config=self.config,
                shared_cache=shared_cache,
                timeout_seconds=timeout_seconds,
            )
        except Exception as exc:  # pragma: no cover - AlertService usually catches
            logger.warning("[MonitorPlan] condition evaluation failed: %s", exc)
            run.outcome = "failed"
            run.detail = str(exc) or "评估失败"
            return run

        target_results = evaluation.get("target_results") or []
        run.evaluated = int(evaluation.get("evaluated_count") or len(target_results))
        messages: List[str] = []
        for target_result in target_results:
            target = str(target_result.get("target") or payload["target"])
            if target:
                run.targets.append(target)
            record_status = str(target_result.get("record_status") or "").lower()
            status = str(target_result.get("status") or "").lower()
            message = str(
                target_result.get("message")
                or target_result.get("reason")
                or ""
            ).strip()
            if target_result.get("triggered"):
                run.usable += 1
                run.items.append({
                    "condition_key": condition_key,
                    "alert_type": alert_type,
                    "condition_summary": condition_summary,
                    "target": target,
                    "display_target": str(
                        target_result.get("display_target")
                        or target_result.get("target")
                        or payload["target"]
                    ),
                    "observed_value": target_result.get("observed_value"),
                    "threshold": target_result.get("threshold"),
                    "message": message,
                    "severity": condition.get("severity") or "warning",
                })
                continue
            if record_status == "skipped":
                run.skipped += 1
                lowered = message.lower()
                if "timed out" in lowered or "timeout" in lowered:
                    run.timeouts += 1
                if message:
                    messages.append(_humanize_reason(message))
            elif record_status == "degraded":
                run.degraded += 1
                lowered = message.lower()
                if "over soft cap" in lowered:
                    match = re.search(r"skipped\s+(\d+)\s+targets", lowered)
                    if match:
                        run.overflow_targets += int(match.group(1))
                if message:
                    messages.append(_humanize_reason(message))
            elif record_status == "failed" or status == "evaluation_error":
                run.failed += 1
                if message:
                    messages.append(_humanize_reason(message))
            else:
                run.usable += 1

        evaluation_status = str(evaluation.get("status") or "").lower()
        evaluation_message = str(
            evaluation.get("message") or evaluation.get("reason") or ""
        ).strip()
        if target_results:
            run.targets_known = True
            if run.usable > 0:
                run.outcome = "ok"
            elif run.failed > 0:
                run.outcome = "failed"
            elif run.degraded > 0:
                run.outcome = "degraded"
            elif run.skipped > 0:
                run.outcome = "skipped"
            else:
                run.outcome = "skipped"
        elif evaluation_status == "evaluation_error" and evaluation_message != "No targets were evaluated":
            run.outcome = "failed"
            run.detail = _humanize_reason(evaluation_message or "评估失败")
            run.targets_known = False
        else:
            run.outcome = "skipped"
            run.targets_known = True
            run.detail = "没有可监控目标（自选或持仓为空）"

        if not run.detail:
            distinct_messages = list(dict.fromkeys(item for item in messages if item))
            if distinct_messages:
                run.detail = "；".join(distinct_messages[:2])[:200]
        if run.outcome == "failed" and not run.detail and evaluation_message:
            run.detail = _humanize_reason(evaluation_message)
        if run.outcome == "skipped" and not run.detail:
            run.detail = "没有可监控目标（自选或持仓为空）"
        return run

    def _collect_triggered(
        self,
        task: Dict[str, Any],
        payload: Dict[str, Any],
    ) -> _EvaluationCollection:
        """Evaluate each condition and aggregate trigger/issue counts."""
        runs: List[_ConditionRun] = []
        shared_cache: Dict[str, Any] = {}
        budget = self.evaluation_budget_seconds
        started = time.monotonic()
        deadline = started + budget if budget > 0 else None
        conditions = payload["conditions"]
        for index, condition in enumerate(conditions):
            if index > 0 and budget >= 0 and (time.monotonic() - started) >= budget:
                for remaining_index in range(index, len(conditions)):
                    remaining_condition = conditions[remaining_index]
                    remaining = len(conditions) - remaining_index
                    runs.append(_ConditionRun(
                        condition_key=_condition_key(remaining_index, remaining_condition),
                        condition=remaining_condition,
                        condition_summary=describe_monitor_condition(
                            str(remaining_condition["alert_type"]),
                            remaining_condition["parameters"],
                        ),
                        outcome="failed",
                        detail=f"总评估超时（{budget:g}s），剩余 {remaining} 个条件未执行",
                        targets_known=False,
                    ))
                break
            timeout_seconds: Optional[float] = None
            if deadline is not None:
                remaining_budget = deadline - time.monotonic()
                if remaining_budget <= 0:
                    remaining = len(conditions) - index
                    runs.append(_ConditionRun(
                        condition_key=_condition_key(index, condition),
                        condition=condition,
                        condition_summary=describe_monitor_condition(
                            str(condition["alert_type"]),
                            condition["parameters"],
                        ),
                        outcome="failed",
                        detail=f"总评估超时（{budget:g}s），剩余 {remaining} 个条件未执行",
                        targets_known=False,
                    ))
                    for remaining_index in range(index + 1, len(conditions)):
                        remaining_condition = conditions[remaining_index]
                        remaining = len(conditions) - remaining_index
                        runs.append(_ConditionRun(
                            condition_key=_condition_key(remaining_index, remaining_condition),
                            condition=remaining_condition,
                            condition_summary=describe_monitor_condition(
                                str(remaining_condition["alert_type"]),
                                remaining_condition["parameters"],
                            ),
                            outcome="failed",
                            detail=f"总评估超时（{budget:g}s），剩余 {remaining} 个条件未执行",
                            targets_known=False,
                        ))
                    break
                timeout_seconds = remaining_budget
            runs.append(
                self._evaluate_condition(
                    task,
                    payload,
                    index,
                    condition,
                    shared_cache=shared_cache,
                    timeout_seconds=timeout_seconds,
                )
            )

        collection = _EvaluationCollection(runs=runs)
        for run in runs:
            collection.evaluated_targets += run.evaluated
            collection.usable_targets += run.usable
            collection.skipped_targets += run.skipped
            collection.degraded_targets += run.degraded
            collection.failed_targets += run.failed
            collection.timeouts += run.timeouts
            collection.overflow_targets += run.overflow_targets
            if run.outcome == "skipped":
                collection.skipped_conditions += 1
            elif run.outcome == "degraded":
                collection.degraded_conditions += 1
            elif run.outcome == "failed":
                collection.failed_conditions += 1
            if run.detail:
                collection.details.append(f"{run.condition_summary}：{run.detail}")
        collection.details = list(dict.fromkeys(collection.details))

        if not runs:
            return collection

        if payload["match_mode"] == "all":
            maps: List[Dict[str, Dict[str, Any]]] = []
            for run in runs:
                maps.append({item["target"]: item for item in run.items})
            common_targets = set(maps[0]) if maps else set()
            for mapping in maps[1:]:
                common_targets &= set(mapping)
            if common_targets:
                all_key = _all_condition_key([run.condition_key for run in runs])
                for target in sorted(common_targets):
                    condition_items = [mapping[target] for mapping in maps]
                    first = condition_items[0]
                    collection.items.append({
                        "condition_key": all_key,
                        "target": target,
                        "display_target": first["display_target"],
                        "severity": _highest_severity(
                            [str(item.get("severity") or "warning") for item in condition_items]
                        ),
                        "conditions": [
                            {
                                "alert_type": item["alert_type"],
                                "summary": item["condition_summary"],
                                "observed_value": item.get("observed_value"),
                                "threshold": item.get("threshold"),
                                "message": item.get("message") or "",
                            }
                            for item in condition_items
                        ],
                    })
        else:
            for run in runs:
                for item in run.items:
                    collection.items.append({
                        "condition_key": item["condition_key"],
                        "target": item["target"],
                        "display_target": item["display_target"],
                        "severity": item.get("severity") or "warning",
                        "conditions": [
                            {
                                "alert_type": item["alert_type"],
                                "summary": item["condition_summary"],
                                "observed_value": item.get("observed_value"),
                                "threshold": item.get("threshold"),
                                "message": item.get("message") or "",
                            }
                        ],
                    })
        return collection

    def _prune_stale_states(
        self,
        task_id: int,
        runs: List[_ConditionRun],
        match_mode: str,
    ) -> None:
        if not task_id or not runs:
            return
        known_keys = {
            run.condition_key
            for run in runs
            if run.targets_known
        }
        valid_pairs = {
            (run.condition_key, target)
            for run in runs
            if run.targets_known
            for target in run.targets
        }
        if match_mode == "all" and all(run.targets_known for run in runs):
            all_key = _all_condition_key([run.condition_key for run in runs])
            known_keys.add(all_key)
            common = set(runs[0].targets)
            for run in runs[1:]:
                common &= set(run.targets)
            for target in common:
                valid_pairs.add((all_key, target))
        if not known_keys:
            return
        try:
            removed = self.db.prune_monitor_plan_states(
                task_id,
                known_condition_keys=known_keys,
                valid_pairs=valid_pairs,
            )
            if removed:
                logger.info(
                    "[MonitorPlan] task %s pruned %s stale cooldown states",
                    task_id,
                    removed,
                )
        except Exception as exc:
            logger.warning(
                "[MonitorPlan] task %s prune cooldown states failed: %s",
                task_id,
                exc,
            )

    @staticmethod
    def _item_summary(item: Dict[str, Any]) -> str:
        parts: List[str] = []
        for condition in item.get("conditions") or []:
            summary = str(condition.get("summary") or condition.get("alert_type") or "")
            observed = _format_result_value(condition.get("observed_value"))
            threshold = _format_result_value(condition.get("threshold"))
            extra: List[str] = []
            if observed is not None:
                extra.append(f"当前 {observed}")
            if threshold is not None:
                extra.append(f"阈值 {threshold}")
            if extra:
                summary = f"{summary}（{'，'.join(extra)}）"
            parts.append(summary)
        return "；".join(part for part in parts if part) or "条件已满足"

    def _build_message(self, task: Dict[str, Any], payload: Dict[str, Any], items: List[Dict[str, Any]]) -> str:
        title = str(task.get("name") or "监控计划")
        lines = [f"## 监控计划命中 · {title}", ""]
        if payload.get("description"):
            lines.append(f"{payload['description']}")
            lines.append("")
        for item in items:
            target_label = str(item.get("display_target") or item.get("target") or "")
            lines.append(
                f"- **{target_label}** · {self._item_summary(item)} · 代码 {item.get('target')}"
            )
        lines.extend([
            "",
            (
                f"> 监控范围：{_scope_label(str(payload.get('target_scope') or ''))}；"
                f"匹配方式：{'全部满足' if payload.get('match_mode') == 'all' else '任一满足'}；"
                f"命中后 {int(payload.get('cooldown_minutes') or 0)} 分钟内不重复提醒。"
            ),
        ])
        return "\n".join(lines)

    def _notify(
        self,
        task: Dict[str, Any],
        content: str,
        severity: str,
        item_id: Optional[int],
    ) -> bool:
        try:
            from src.services.proactive_notifications import in_quiet_hours, send_proactive_message

            if in_quiet_hours(self.config):
                return False
            if self.notifier is None:
                from src.notification import NotificationService

                self.notifier = NotificationService()
            now = self._now()
            return bool(send_proactive_message(
                self.notifier,
                self.config,
                content,
                severity=severity,
                dedup_key=f"monitor-plan:{task.get('id')}:{now:%Y%m%d%H%M}",
                cooldown_key=f"monitor_plan_{task.get('id')}",
                item_id=item_id,
            ))
        except Exception as exc:
            logger.warning("[MonitorPlan] task %s push notification failed: %s", task.get("id"), exc)
            return False

    @staticmethod
    def _summary_payload(
        collection: _EvaluationCollection,
        *,
        triggered_count: int = 0,
        suppressed: int = 0,
        inbox_message_id: Optional[int] = None,
        notified: bool = False,
        items: Optional[List[Dict[str, Any]]] = None,
        status_reason: str = "",
    ) -> Dict[str, Any]:
        return {
            "monitor_plan": {
                "conditions": len(collection.runs),
                "evaluated": collection.evaluated_targets,
                "usable": collection.usable_targets,
                "skipped": collection.skipped_targets,
                "degraded": collection.degraded_targets,
                "failed": collection.failed_targets,
                "timeouts": collection.timeouts,
                "overflow": collection.overflow_targets,
                "skipped_conditions": collection.skipped_conditions,
                "degraded_conditions": collection.degraded_conditions,
                "failed_conditions": collection.failed_conditions,
                "triggered": triggered_count,
                "suppressed": suppressed,
                "inbox_message_id": inbox_message_id,
                "notified": notified,
                "status_reason": status_reason,
                "items": items or [],
            }
        }

    def evaluate_task(self, task: Dict[str, Any]) -> Tuple[str, str, Dict[str, Any]]:
        """Evaluate one monitor-plan task and return (status, message, summary)."""
        task_id = int(task.get("id") or 0)
        try:
            payload = normalize_monitor_plan_payload(task.get("payload"))
        except MonitorPlanValidationError as exc:
            message = f"监控计划配置无效：{exc}"
            return "failed", message, self._summary_payload(
                _EvaluationCollection(),
                status_reason=str(exc),
            )

        now = self._now()
        collection = self._collect_triggered(task, payload)
        self._prune_stale_states(task_id, collection.runs, payload["match_mode"])
        condition_count = len(payload["conditions"])
        reason = collection.reason_text

        if collection.failed_conditions and collection.failed_conditions >= condition_count:
            detail = reason or "所有条件评估失败"
            return "failed", f"监控计划执行失败：{detail}", self._summary_payload(
                collection,
                status_reason=detail,
            )

        cooldown_minutes = int(payload["cooldown_minutes"])
        cooldown_until = now + timedelta(minutes=cooldown_minutes)
        suppressed = 0
        newly_triggered: List[Dict[str, Any]] = []
        for item in collection.items:
            try:
                claimed = self.db.claim_monitor_plan_state(
                    task_id=task_id,
                    condition_key=str(item["condition_key"]),
                    target=str(item["target"]),
                    now=now,
                    cooldown_until=cooldown_until,
                )
            except Exception as exc:
                logger.warning("[MonitorPlan] task %s cooldown claim failed: %s", task_id, exc)
                suppressed += 1
                continue
            if not claimed:
                suppressed += 1
                continue
            newly_triggered.append(item)

        inbox_message_id: Optional[int] = None
        notified = False
        severity = _highest_severity([str(item.get("severity") or "info") for item in newly_triggered])
        content: Optional[str] = None
        if newly_triggered:
            content = self._build_message(task, payload, newly_triggered)
            if payload.get("inbox"):
                try:
                    inbox_message_id = int(self.db.save_proactive_message(
                        "monitor",
                        str(task.get("name") or "监控计划"),
                        content,
                    ))
                except Exception as exc:
                    logger.warning("[MonitorPlan] task %s inbox write failed: %s", task_id, exc)
            if payload.get("notify"):
                notified = self._notify(task, content, severity, inbox_message_id)
            handled = inbox_message_id is not None or notified
            if handled:
                for item in newly_triggered:
                    try:
                        self.db.upsert_monitor_plan_state(
                            task_id=task_id,
                            condition_key=str(item["condition_key"]),
                            target=str(item["target"]),
                            last_triggered_at=now,
                            cooldown_until=cooldown_until,
                            last_status="triggered",
                        )
                    except Exception as exc:
                        logger.warning("[MonitorPlan] task %s state write failed: %s", task_id, exc)
            else:
                for item in newly_triggered:
                    try:
                        self.db.release_monitor_plan_claim(
                            task_id=task_id,
                            condition_key=str(item["condition_key"]),
                            target=str(item["target"]),
                        )
                    except Exception as exc:
                        logger.warning("[MonitorPlan] task %s release claim failed: %s", task_id, exc)

        summary_items = [
            {
                "target": item.get("target"),
                "display_target": item.get("display_target"),
                "severity": item.get("severity"),
                "summary": self._item_summary(item),
                "conditions": item.get("conditions") or [],
            }
            for item in newly_triggered[:20]
        ]

        if newly_triggered:
            targets = "、".join(
                dict.fromkeys(str(item.get("display_target") or item.get("target") or "") for item in newly_triggered)
            )
            message = f"监控计划命中 {len(newly_triggered)} 项：{targets[:200]}"
            if suppressed:
                message = f"{message}（另有 {suppressed} 项仍在冷却期）"
            if collection.has_issues:
                message = f"{message}（部分评估异常：{reason}）"
                status = "degraded"
            else:
                status = "success"
        elif suppressed:
            message = f"监控命中 {suppressed} 项，但仍在冷却期内，未重复提醒"
            if collection.has_issues:
                message = f"{message}（部分评估异常：{reason}）"
                status = "degraded"
            else:
                status = "success"
        elif collection.usable_targets == 0:
            if collection.failed_conditions:
                status = "failed"
                message = f"监控计划执行失败：{reason}"
            elif collection.timeouts or collection.degraded_conditions or collection.degraded_targets:
                status = "degraded"
                message = f"监控未完成：{reason}"
            else:
                status = "skipped"
                message = f"监控已跳过：{reason}"
        elif collection.has_issues:
            status = "degraded"
            message = (
                f"监控部分完成：已检查 {collection.usable_targets} 个可用目标，未触发；"
                f"另有 {reason}"
            )
        else:
            message = f"监控正常：已检查 {condition_count} 个条件，未触发"
            status = "success"

        summary = self._summary_payload(
            collection,
            triggered_count=len(newly_triggered),
            suppressed=suppressed,
            inbox_message_id=inbox_message_id,
            notified=notified,
            items=summary_items,
            status_reason=reason if collection.has_issues else "",
        )
        return status, message, summary
