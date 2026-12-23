# -*- coding: utf-8 -*-
"""
Shared runner — extracted LLM + tool execution loop.

Provides ``run_agent_loop``, the single authoritative implementation of the
ReAct execute-loop that was previously inlined inside ``AgentExecutor._run_loop``.
All current and future agents should delegate to this runner instead of
re-implementing the loop themselves.

Design goals:
- Keep the same observable behaviour as the original ``_run_loop``
- Accept pluggable callbacks for progress, message history, and result handling
- Remain stateless — all mutable state lives in the caller
"""

from __future__ import annotations

import json
import logging
import re
import threading
import time
import contextvars
from dataclasses import dataclass, field
from datetime import datetime
from queue import Empty, Queue
from typing import Any, Callable, Dict, List, Optional

from src.agent.action_contract import (
    ACTION_EXECUTED_KINDS,
    ACTION_PROPOSAL_KINDS,
    ACTION_TASK_KINDS,
)
from src.agent.llm_adapter import LLMCallCancelled, LLMToolAdapter
from src.agent.dashboard_payload import sanitize_agent_dashboard_payload
from src.agent.protocols import StageFailureReason
from src.agent.stage_labels import stage_done_message, stage_start_message
from src.agent.stream_events import stream_event
from src.agent.tools.registry import ToolRegistry
from src.agent.tools.execution import (
    _build_tool_cache_key,
    _guard_tool_stock_scope,
    _is_non_retriable_tool_result,
    _is_stock_scoped_tool,
    _normalize_guard_stock_code,
    _normalize_tool_stock_code,
    execute_runner_tool_call,
    serialize_tool_result,
)
from src.agent.stock_scope import StockScope
from src.llm.usage import should_persist_usage_telemetry
from src.utils.data_processing import normalize_report_signal_attribution
from src.storage import persist_llm_usage as _persist_usage

logger = logging.getLogger(__name__)

__all__ = [
    "RunLoopResult",
    "parse_dashboard_json",
    "run_agent_loop",
    "serialize_tool_result",
    "try_parse_json",
    "_build_tool_cache_key",
    "_guard_tool_stock_scope",
    "_is_non_retriable_tool_result",
    "_is_stock_scoped_tool",
    "_normalize_guard_stock_code",
    "_normalize_tool_stock_code",
]

# Tool name → friendly label for progress messages
_THINKING_TOOL_LABELS: Dict[str, str] = {
    "get_realtime_quote": "行情获取",
    "get_daily_history": "K线数据获取",
    "analyze_trend": "技术指标分析",
    "get_chip_distribution": "筹码分布分析",
    "get_capital_flow": "资金流分析",
    "get_portfolio_snapshot": "持仓快照获取",
    "search_stock_news": "新闻搜索",
    "search_comprehensive_intel": "综合情报搜索",
    "get_market_indices": "市场概览获取",
    "get_sector_rankings": "行业板块分析",
    "get_analysis_context": "历史分析上下文",
    "get_stock_info": "基本信息获取",
    "analyze_pattern": "K线形态识别",
    "get_volume_analysis": "量能分析",
    "calculate_ma": "均线计算",
    "get_skill_backtest_summary": "技能回测概览",
    "get_strategy_backtest_summary": "策略回测概览",
    "get_stock_backtest_summary": "个股回测数据",
    "propose_alert_rule_change": "告警规则提案生成",
    "propose_portfolio_trade": "持仓录入提案生成",
    "propose_portfolio_trade_delete": "持仓交易删除提案生成",
    "propose_portfolio_ledger_entry": "持仓流水提案生成",
    "propose_portfolio_account_change": "持仓账户提案生成",
    "propose_signal_change": "决策信号提案生成",
    "propose_paper_reset": "模拟盘重置提案生成",
    # Site write proposals (Task 13).
    "propose_history_deletion": "历史删除提案生成",
    "propose_intelligence_source_change": "情报源提案生成",
    "propose_config_update": "配置修改提案生成",
    "propose_scheduler_run": "调度执行提案生成",
    "propose_notification_test": "通知测试提案生成",
    # Site read tools (Task 8) and low-risk direct actions (Task 9).
    "get_history_view": "读取分析历史",
    "get_alert_view": "读取告警视图",
    "get_analysis_task_view": "读取分析任务",
    "get_backtest_view": "读取回测统计",
    "get_screening_view": "读取选股视图",
    "get_signal_view": "读取决策信号",
    "get_fund_review_view": "读取基金复盘",
    "get_paper_view": "读取模拟盘",
    "get_portfolio_ledger_view": "读取持仓账本",
    "get_intelligence_view": "读取情报视图",
    "get_config_view": "读取系统配置",
    "get_scheduler_view": "读取调度状态",
    "get_usage_view": "读取 Token 用量",
    "get_data_quality_view": "读取数据质量异常",
    "get_notification_delivery_view": "读取通知投递记录",
    "get_inbox_view": "读取提醒收件箱",
    "get_scheduled_tasks_view": "读取定时任务与监控计划",
    "manage_watchlist": "管理自选",
    "set_alert_rule_enabled": "启停告警规则",
    "dry_run_alert_rule": "预览告警规则",
    "refresh_fx_rates": "刷新汇率",
    "refresh_paper_valuation": "刷新模拟盘估值",
    "test_intelligence_source": "测试情报源",
    "test_llm_channel": "测试 LLM 渠道",
    # Site task tools (Task 11).
    "start_stock_analysis": "提交股票分析",
    "start_market_review": "提交大盘复盘",
    "run_backtest": "提交回测任务",
    "start_screening": "提交选股任务",
    "fetch_intelligence": "抓取情报",
    "backfill_fund_nav_reviews": "补录基金复盘",
    "run_fund_nav_reviews": "评估基金复盘",
    "run_signal_outcomes": "评估信号后验",
    "backfill_paper_signals": "回填模拟盘信号",
    "run_paper_auto_trade": "执行模拟盘自动交易",
    "run_proactive_brief": "生成助手日报",
    "run_proactive_events": "分析事件提醒",
    "run_proactive_weekly": "生成每周复盘",
    "run_proactive_opportunity": "执行机会扫描",
    "run_proactive_data_refresh": "刷新主动数据",
    "create_scheduled_task": "创建定时任务",
    "update_scheduled_task": "修改定时任务",
    "set_scheduled_task_enabled": "启停定时任务",
    "run_scheduled_task_now": "执行定时任务",
    "propose_scheduled_task_delete": "生成定时任务删除提案",
}


# ============================================================
# RunLoopResult — the output of one run_agent_loop invocation
# ============================================================

@dataclass
class RunLoopResult:
    """Output produced by :func:`run_agent_loop`."""

    success: bool = False
    content: str = ""
    tool_calls_log: List[Dict[str, Any]] = field(default_factory=list)
    total_steps: int = 0
    total_tokens: int = 0
    provider: str = ""
    models_used: List[str] = field(default_factory=list)
    error: Optional[str] = None
    failure_reason: Optional[StageFailureReason] = None
    # True when the caller's cancel event stopped the run. Carried explicitly
    # instead of being re-derived from the event so callers mapping this to a
    # public error code do not depend on the event's state after the loop.
    cancelled: bool = False
    # Raw messages list at the end of the loop (callers may want to persist)
    messages: List[Dict[str, Any]] = field(default_factory=list)

    @property
    def model(self) -> str:
        """Comma-separated de-duplicated model names used during the run."""
        return ", ".join(dict.fromkeys(m for m in self.models_used if m))


# ============================================================
# Helpers
# ============================================================

def parse_dashboard_json(content: str) -> Optional[Dict[str, Any]]:
    """Extract and parse a Decision Dashboard JSON from agent text.

    Tries multiple strategies:
    1. Markdown code blocks (```json ... ```)
    2. Raw JSON parse
    3. ``json_repair`` library
    4. Brace-delimited substring
    """
    if not content:
        return None

    from json_repair import repair_json

    # Strategy 1: markdown code blocks
    json_blocks = re.findall(r"```(?:json)?\s*\n?(.*?)\n?```", content, re.DOTALL)
    if json_blocks:
        for block in json_blocks:
            parsed = _try_parse_json(block)
            if parsed is not None:
                return _finalize_dashboard_payload(parsed)
            parsed = _try_repair_json(block, repair_json)
            if parsed is not None:
                return _finalize_dashboard_payload(parsed)

    # Strategy 2: raw parse
    parsed = _try_parse_json(content)
    if parsed is not None:
        return _finalize_dashboard_payload(parsed)

    # Strategy 3: json_repair on full content
    parsed = _try_repair_json(content, repair_json)
    if parsed is not None:
        return _finalize_dashboard_payload(parsed)

    # Strategy 4: brace-delimited
    brace_start = content.find("{")
    brace_end = content.rfind("}")
    if brace_start >= 0 and brace_end > brace_start:
        candidate = content[brace_start : brace_end + 1]
        parsed = _try_parse_json(candidate)
        if parsed is not None:
            return _finalize_dashboard_payload(parsed)
        parsed = _try_repair_json(candidate, repair_json)
        if parsed is not None:
            return _finalize_dashboard_payload(parsed)

    logger.warning("Failed to parse dashboard JSON from agent response")
    return None


def _finalize_dashboard_payload(payload: Dict[str, Any]) -> Dict[str, Any]:
    """Sanitize reserved fields before running normal dashboard normalization."""
    sanitized = sanitize_agent_dashboard_payload(payload)
    normalize_report_signal_attribution(sanitized)
    return sanitized


def try_parse_json(text: str) -> Optional[Dict[str, Any]]:
    """Best-effort JSON dict extraction from LLM text.

    Handles:
    1. Direct JSON parse
    2. Markdown code fences (```json ... ```)
    3. Brace-delimited substring
    4. ``json_repair`` fallback for slightly malformed JSON

    This is the shared utility that all agent ``post_process`` methods
    should use instead of duplicating the same logic.
    """
    if not text:
        return None

    candidates: List[str] = []
    cleaned = text.strip()
    if cleaned:
        candidates.append(cleaned)

    if cleaned.startswith("```"):
        unfenced = re.sub(r'^```(?:json)?\s*', '', cleaned)
        unfenced = re.sub(r'\s*```$', '', unfenced)
        if unfenced:
            candidates.append(unfenced.strip())

    fenced_blocks = re.findall(r"```(?:json)?\s*\n?(.*?)\n?```", text, re.DOTALL)
    for block in fenced_blocks:
        block = block.strip()
        if block:
            candidates.append(block)

    start = text.find("{")
    end = text.rfind("}")
    if start >= 0 and end > start:
        snippet = text[start:end + 1].strip()
        if snippet:
            candidates.append(snippet)

    seen: set[str] = set()
    unique_candidates: List[str] = []
    for candidate in candidates:
        if candidate not in seen:
            seen.add(candidate)
            unique_candidates.append(candidate)

    for candidate in unique_candidates:
        try:
            obj = json.loads(candidate)
            if isinstance(obj, dict):
                return obj
        except (json.JSONDecodeError, ValueError):
            continue

    try:
        from json_repair import repair_json
    except Exception:
        repair_json = None

    if repair_json is not None:
        for candidate in unique_candidates:
            repaired = _try_repair_json(candidate, repair_json)
            if repaired is not None:
                return repaired

    return None


# Keep private alias used internally by parse_dashboard_json
_try_parse_json = try_parse_json


def _try_repair_json(text: str, repair_fn: Callable) -> Optional[Dict[str, Any]]:
    try:
        repaired = repair_fn(text)
        obj = json.loads(repaired)
        return obj if isinstance(obj, dict) else None
    except Exception:
        return None


def _remaining_timeout_seconds(
    start_time: float,
    max_wall_clock_seconds: Optional[float],
) -> Optional[float]:
    """Return remaining wall-clock budget in seconds, or None when disabled."""
    if max_wall_clock_seconds is None or max_wall_clock_seconds <= 0:
        return None
    return max(0.0, float(max_wall_clock_seconds) - (time.time() - start_time))


def _build_timeout_result(
    *,
    start_time: float,
    max_wall_clock_seconds: float,
    step: int,
    tool_calls_log: List[Dict[str, Any]],
    total_tokens: int,
    provider_used: str,
    models_used: List[str],
    messages: List[Dict[str, Any]],
) -> RunLoopResult:
    elapsed = time.time() - start_time
    return RunLoopResult(
        success=False,
        content="",
        tool_calls_log=tool_calls_log,
        total_steps=step,
        total_tokens=total_tokens,
        provider=provider_used,
        models_used=models_used,
        error=f"Agent timed out after {elapsed:.2f}s (limit: {max_wall_clock_seconds:.2f}s)",
        failure_reason=StageFailureReason.TIMEOUT,
        messages=messages,
    )


def _build_budget_guard_result(
    *,
    start_time: float,
    step: int,
    tool_calls_log: List[Dict[str, Any]],
    total_tokens: int,
    provider_used: str,
    models_used: List[str],
    messages: List[Dict[str, Any]],
    remaining_timeout_s: float,
    min_step_budget_s: float,
) -> RunLoopResult:
    elapsed = time.time() - start_time
    return RunLoopResult(
        success=False,
        content="",
        tool_calls_log=tool_calls_log,
        total_steps=step,
        total_tokens=total_tokens,
        provider=provider_used,
        models_used=models_used,
        error=(
            "Agent step skipped due to insufficient budget: "
            f"{remaining_timeout_s:.2f}s remaining, minimum {min_step_budget_s:.1f}s required"
        ),
        failure_reason=StageFailureReason.BUDGET_SKIP,
        messages=messages,
    )


def _build_cancelled_result(
    *,
    step: int,
    tool_calls_log: List[Dict[str, Any]],
    total_tokens: int,
    provider_used: str,
    models_used: List[str],
    messages: List[Dict[str, Any]],
) -> RunLoopResult:
    """Build the result for a run the caller stopped mid-flight."""
    return RunLoopResult(
        success=False,
        content="",
        tool_calls_log=tool_calls_log,
        total_steps=step,
        total_tokens=total_tokens,
        provider=provider_used,
        models_used=models_used,
        error="Agent request was cancelled",
        failure_reason=None,
        cancelled=True,
        messages=messages,
    )


# ============================================================
# Core loop
# ============================================================

def run_agent_loop(
    *,
    messages: List[Dict[str, Any]],
    tool_registry: ToolRegistry,
    llm_adapter: LLMToolAdapter,
    max_steps: int = 10,
    progress_callback: Optional[Callable[[Dict[str, Any]], None]] = None,
    thinking_labels: Optional[Dict[str, str]] = None,
    max_wall_clock_seconds: Optional[float] = None,
    tool_call_timeout_seconds: Optional[float] = None,
    stock_scope: Optional[StockScope] = None,
    emit_stage_events: bool = True,
    cancel_event: Optional[threading.Event] = None,
) -> RunLoopResult:
    """Execute the ReAct LLM ↔ tool loop.

    This is the *single shared implementation* of the agent execution loop.
    Both the legacy ``AgentExecutor`` and any future multi-agent runner
    should delegate here.

    Args:
        messages: The initial message list (system + user + optional history).
                  **Mutated in-place** — tool results are appended.
        tool_registry: Registry of callable tools.
        llm_adapter: LLM backend (handles multi-provider fallback).
        max_steps: Maximum number of LLM round-trips.
        progress_callback: Optional callback receiving progress dicts.
        thinking_labels: Override map of tool_name → friendly label.
        max_wall_clock_seconds: Optional overall timeout budget for the loop.
        tool_call_timeout_seconds: Optional timeout for one parallel tool batch.
        emit_stage_events: Whether to emit the synthetic ``agent_loop``
            stage lifecycle. Orchestrated business stages disable this so
            ``stage_start`` / ``stage_done`` only describe real stages.
        cancel_event: Optional event set by the caller to stop the run. Checked
            before each step and inside streaming LLM calls (via the adapter).
            When set, the loop returns a result with ``cancelled=True`` rather
            than finishing the current step. It is deliberately *not* threaded
            into ``ToolAccessContext``: doing so would flip the tool surface to
            controlled execution and refuse every tool not marked
            ``cancellation_safe``, turning one stop into a broken toolset. An
            in-flight tool call therefore finishes; the interruption lands at
            the next LLM call or step boundary.

    Returns:
        A :class:`RunLoopResult` with the final content, stats, and the
        (mutated) messages list.
    """
    labels = thinking_labels or _THINKING_TOOL_LABELS
    tool_decls = tool_registry.to_openai_tools()

    start_time = time.time()
    tool_calls_log: List[Dict[str, Any]] = []
    non_retriable_tool_results: Dict[str, str] = {}
    total_tokens = 0
    provider_used = ""
    models_used: List[str] = []

    # Minimum seconds needed for a meaningful LLM round-trip.  If the
    # remaining budget is positive but below this threshold, the step will
    # almost certainly timeout mid-call, wasting a billed request.  Only
    # enforced from step 2 onwards so the first step always gets a chance
    # even when the total budget is small.
    _MIN_STEP_BUDGET_S = 8.0

    def _finish(result: RunLoopResult) -> RunLoopResult:
        if progress_callback and emit_stage_events:
            progress_callback(
                stream_event(
                    "stage_done",
                    stage="agent_loop",
                    status="completed" if result.success else "failed",
                    message=stage_done_message(
                        "agent_loop", "completed" if result.success else "failed"
                    ),
                    duration=round(time.time() - start_time, 2),
                )
            )
        return result

    if progress_callback and emit_stage_events:
        progress_callback(
            stream_event(
                "stage_start",
                stage="agent_loop",
                message=stage_start_message("agent_loop"),
            )
        )

    for step in range(max_steps):
        if cancel_event is not None and cancel_event.is_set():
            logger.info("Agent run cancelled before step %d", step + 1)
            return _finish(_build_cancelled_result(
                step=step,
                tool_calls_log=tool_calls_log,
                total_tokens=total_tokens,
                provider_used=provider_used,
                models_used=models_used,
                messages=messages,
            ))

        remaining_timeout = _remaining_timeout_seconds(start_time, max_wall_clock_seconds)
        timeout_exhausted = remaining_timeout is not None and remaining_timeout <= 0
        budget_guard_triggered = (
            not timeout_exhausted
            and remaining_timeout is not None
            and step > 0
            and remaining_timeout <= _MIN_STEP_BUDGET_S
        )
        if timeout_exhausted or budget_guard_triggered:
            if budget_guard_triggered:
                logger.warning(
                    "Agent budget too low for step %d (%.1fs remaining, min %.1fs)",
                    step + 1,
                    remaining_timeout,
                    _MIN_STEP_BUDGET_S,
                )
                return _finish(_build_budget_guard_result(
                    start_time=start_time,
                    step=step,
                    tool_calls_log=tool_calls_log,
                    total_tokens=total_tokens,
                    provider_used=provider_used,
                    models_used=models_used,
                    messages=messages,
                    remaining_timeout_s=remaining_timeout,
                    min_step_budget_s=_MIN_STEP_BUDGET_S,
                ))

            if remaining_timeout <= 0:
                logger.warning("Agent timed out before step %d", step + 1)
            return _finish(_build_timeout_result(
                start_time=start_time,
                max_wall_clock_seconds=float(max_wall_clock_seconds),
                step=step,
                tool_calls_log=tool_calls_log,
                total_tokens=total_tokens,
                provider_used=provider_used,
                models_used=models_used,
                messages=messages,
            ))

        logger.info("Agent step %d/%d", step + 1, max_steps)

        # --- progress: thinking ---
        if progress_callback:
            if not tool_calls_log:
                thinking_msg = "正在制定分析路径..."
            else:
                last_tool = tool_calls_log[-1].get("tool", "")
                label = labels.get(last_tool, last_tool)
                thinking_msg = f"「{label}」已完成，继续深入分析..."
            progress_callback(stream_event("thinking", step=step + 1, message=thinking_msg))

        # --- LLM call ---
        try:
            response = llm_adapter.call_with_tools(
                messages,
                tool_decls,
                timeout=remaining_timeout,
                progress_callback=progress_callback,
                cancel_event=cancel_event,
            )
        except LLMCallCancelled:
            # Stopped while generating: report it instead of letting the loop
            # treat this as a failed model call and try the next step.
            logger.info("Agent run cancelled during LLM call at step %d", step + 1)
            return _finish(_build_cancelled_result(
                step=step + 1,
                tool_calls_log=tool_calls_log,
                total_tokens=total_tokens,
                provider_used=provider_used,
                models_used=models_used,
                messages=messages,
            ))
        provider_used = response.provider
        total_tokens += (response.usage or {}).get("total_tokens", 0)
        m = getattr(response, "model", "") or response.provider
        if m and m != "error":
            models_used.append(m)
        model_for_usage = m or response.provider
        if model_for_usage and model_for_usage != "error" and should_persist_usage_telemetry(response.usage):
            _persist_usage(response.usage, model_for_usage, call_type="agent")

        remaining_timeout = _remaining_timeout_seconds(start_time, max_wall_clock_seconds)
        if remaining_timeout is not None and remaining_timeout <= 0:
            logger.warning("Agent timed out after LLM call at step %d", step + 1)
            return _finish(_build_timeout_result(
                start_time=start_time,
                max_wall_clock_seconds=float(max_wall_clock_seconds),
                step=step + 1,
                tool_calls_log=tool_calls_log,
                total_tokens=total_tokens,
                provider_used=provider_used,
                models_used=models_used,
                messages=messages,
            ))

        if response.tool_calls:
            # ---- tool execution branch ----
            logger.info(
                "Agent requesting %d tool call(s): %s",
                len(response.tool_calls),
                [tc.name for tc in response.tool_calls],
            )

            # Append assistant message (with tool_calls) to history
            assistant_msg: Dict[str, Any] = {
                "role": "assistant",
                "content": response.content,
                "_trace_provider": response.provider,
                "_trace_model": m,
                "tool_calls": [
                    {
                        "id": tc.id,
                        "name": tc.name,
                        "arguments": tc.arguments,
                        **({"provider_specific_fields": tc.provider_specific_fields} if tc.provider_specific_fields else {}),
                        **({"thought_signature": tc.thought_signature} if tc.thought_signature is not None else {}),
                    }
                    for tc in response.tool_calls
                ],
            }
            if response.reasoning_content is not None:
                assistant_msg["reasoning_content"] = response.reasoning_content
            if response.provider_blocks:
                assistant_msg["provider_blocks"] = response.provider_blocks
            messages.append(assistant_msg)

            # Execute tools (parallel when > 1)
            effective_tool_timeout = tool_call_timeout_seconds
            if remaining_timeout is not None:
                effective_tool_timeout = min(
                    remaining_timeout,
                    tool_call_timeout_seconds if tool_call_timeout_seconds and tool_call_timeout_seconds > 0 else remaining_timeout,
                )
            tool_results = _execute_tools(
                response.tool_calls,
                tool_registry,
                step + 1,
                progress_callback,
                tool_calls_log,
                non_retriable_tool_results,
                tool_wait_timeout_seconds=effective_tool_timeout,
                stock_scope=stock_scope,
            )

            # Append tool results preserving original call order
            tc_order = {tc.id: i for i, tc in enumerate(response.tool_calls)}
            tool_results.sort(key=lambda x: tc_order.get(x["tc"].id, 0))
            for tr in tool_results:
                messages.append(
                    {
                        "role": "tool",
                        "name": tr["tc"].name,
                        "tool_call_id": tr["tc"].id,
                        "content": tr["result_str"],
                    }
                )

            remaining_timeout = _remaining_timeout_seconds(start_time, max_wall_clock_seconds)
            if remaining_timeout is not None and remaining_timeout <= 0:
                logger.warning("Agent timed out after tool execution at step %d", step + 1)
                return _finish(_build_timeout_result(
                    start_time=start_time,
                    max_wall_clock_seconds=float(max_wall_clock_seconds),
                    step=step + 1,
                    tool_calls_log=tool_calls_log,
                    total_tokens=total_tokens,
                    provider_used=provider_used,
                    models_used=models_used,
                    messages=messages,
                ))

        else:
            # ---- final answer branch ----
            logger.info(
                "Agent completed in %d steps (%.1fs, %d tokens)",
                step + 1,
                time.time() - start_time,
                total_tokens,
            )
            if progress_callback:
                progress_callback(stream_event("generating", step=step + 1, message="正在生成最终分析..."))

            final_content = response.content or ""
            is_error = response.provider == "error"

            return _finish(RunLoopResult(
                success=not is_error and bool(final_content),
                content=final_content if not is_error else "",
                tool_calls_log=tool_calls_log,
                total_steps=step + 1,
                total_tokens=total_tokens,
                provider=provider_used,
                models_used=models_used,
                error=final_content if is_error else None,
                failure_reason=(StageFailureReason.STAGE_FAILURE if is_error else None),
                messages=messages,
            ))

    # Max steps exceeded
    logger.warning("Agent hit max steps (%d)", max_steps)
    return _finish(RunLoopResult(
        success=False,
        content="",
        tool_calls_log=tool_calls_log,
        total_steps=max_steps,
        total_tokens=total_tokens,
        provider=provider_used,
        models_used=models_used,
        error=f"Agent exceeded max steps ({max_steps}). Try increasing AGENT_MAX_STEPS if analysis tasks are complex.",
        failure_reason=StageFailureReason.STAGE_FAILURE,
        messages=messages,
    ))


# ============================================================
# Internal tool execution
# ============================================================

# 按工具策略的 execution_mode 选择可发射的 kind 白名单；越界的 kind 一律不发射，
# 避免出现前端无法处理的卡片。
_ACTION_KINDS = {
    "proposal": ACTION_PROPOSAL_KINDS,
    "direct": ACTION_EXECUTED_KINDS,
    "task": ACTION_TASK_KINDS,
}


def _log_action_rejected(tool_name: str, kind: Any, reason: str) -> None:
    """Log exactly one rejection line for an action-mode tool result."""
    safe_kind = kind if isinstance(kind, str) and kind else "-"
    logger.info(
        "[AgentAction] agent_action=action_rejected tool=%s kind=%s success=false reason=%s",
        tool_name,
        safe_kind,
        reason,
    )


def _maybe_emit_action_event(
    tc,
    result_str: str,
    progress_callback: Optional[Callable[[Dict[str, Any]], None]],
    step: int,
    tool_registry: ToolRegistry,
) -> str:
    """Emit one action event for direct/proposal/task tools and hide raw JSON from the model.

    Payload validation and the ``[AgentAction]`` audit line run for every action-mode
    tool call, even when no ``progress_callback`` is attached (headless runs still
    need the audit trail).  Only the SSE emission itself is conditional.
    """
    tool_def = tool_registry.get(tc.name)
    if tool_def is None:
        return result_str
    mode = tool_def.policy.execution_mode
    allowed = _ACTION_KINDS.get(mode)
    if allowed is None:
        return result_str
    try:
        payload = json.loads(result_str)
    except (TypeError, ValueError):
        _log_action_rejected(tc.name, None, "invalid_json")
        return result_str
    if not isinstance(payload, dict):
        _log_action_rejected(tc.name, None, "payload_not_object")
        return result_str
    kind = payload.get("kind")
    summary = payload.get("summary")
    # kind 必须是字符串且在该模式的白名单内（字符串判断同时挡住 list/dict 这类不可哈希取值）。
    if not isinstance(kind, str) or kind not in allowed:
        _log_action_rejected(tc.name, kind, "invalid_kind")
        return result_str
    # 空白摘要与前端 `parseActionProposalEvent`（types/actionProposal.ts）的拒绝条件逐字对齐：
    # 前端丢弃它、后端却当成功并回写 `{"message": ""}`，模型会照此宣称「已生成确认卡片」，
    # 而用户什么也没看到——两层判断必须同一套，谁都不许单独放宽。
    if not isinstance(summary, str) or not summary.strip():
        _log_action_rejected(tc.name, kind, "blank_summary")
        return result_str

    if mode == "proposal":
        proposal = payload.get("proposal")
        if not isinstance(proposal, dict):
            _log_action_rejected(tc.name, kind, "invalid_proposal")
            return result_str
        logger.info(
            "[AgentAction] agent_action=proposal_emitted tool=%s kind=%s success=true summary=%s",
            tc.name,
            kind,
            summary,
        )
        if progress_callback:
            progress_callback(
                stream_event("action_proposal", kind=kind, proposal=proposal, summary=summary)
            )
    elif mode == "direct":
        result = payload.get("result")
        undo_hint = payload.get("undo_hint")
        if not isinstance(result, dict) or not isinstance(undo_hint, str):
            _log_action_rejected(tc.name, kind, "invalid_result")
            return result_str
        # 与 ToolDefinition.validate_action_policy() 的非空要求对齐：空提示的已执行
        # 卡片等于没有撤销出口。
        if not undo_hint.strip():
            _log_action_rejected(tc.name, kind, "blank_undo_hint")
            return result_str
        logger.info(
            "[AgentAction] agent_action=direct_executed tool=%s kind=%s success=true summary=%s",
            tc.name,
            kind,
            summary,
        )
        if progress_callback:
            progress_callback(stream_event(
                "action_executed",
                kind=kind,
                summary=summary,
                result=result,
                undo_hint=undo_hint,
            ))
    else:
        task_id = payload.get("task_id")
        status_endpoint = payload.get("status_endpoint")
        if not isinstance(task_id, str) or not isinstance(status_endpoint, str):
            _log_action_rejected(tc.name, kind, "invalid_task_payload")
            return result_str
        logger.info(
            "[AgentAction] agent_action=task_submitted tool=%s kind=%s success=true task_id=%s summary=%s",
            tc.name,
            kind,
            task_id,
            summary,
        )
        if progress_callback:
            progress_callback(stream_event(
                "action_task",
                kind=kind,
                summary=summary,
                task_id=task_id,
                status_endpoint=status_endpoint,
                poll_interval_ms=2000,
            ))
    return json.dumps({"message": summary}, ensure_ascii=False)


class _BoundedToolCall:
    """Run one tool call on a daemon worker thread with a bounded wait.

    ``ThreadPoolExecutor`` cannot be abandoned once a call overruns its
    timeout: its worker threads are non-daemon and are joined when the
    interpreter exits, so a tool blocked inside a third-party library outlives
    the timeout and can keep the whole process from shutting down. ``future.
    cancel()`` does not help either — it is a no-op on a call that already
    started. Python cannot force-stop a thread blocked in such a library, so
    the call runs on a daemon thread instead: the caller stops waiting on
    schedule, and a stuck call cannot hold the process open. Same tradeoff as
    ``src/services/screening/source_guard.call_with_timeout``.

    The caller's context is copied per worker (``copy_context().run``) so
    ContextVar state such as the frozen target date still reaches the tool.

    A call that overruns is abandoned rather than cancelled: if it ever
    returns, its result is discarded and it stays in ``_result``.
    """

    def __init__(
        self,
        func: Callable[..., Any],
        tool_call: Any,
        *,
        name: str,
        completed: Optional["Queue[_BoundedToolCall]"] = None,
    ):
        self._context = contextvars.copy_context()
        self._result: "Queue[tuple[bool, Any]]" = Queue(maxsize=1)
        self._completed = completed
        self.tool_call = tool_call
        self._thread = threading.Thread(
            target=self._invoke, args=(func, tool_call), name=name, daemon=True
        )
        self._thread.start()

    def _invoke(self, func: Callable[..., Any], tool_call: Any) -> None:
        try:
            outcome: tuple[bool, Any] = (True, self._context.run(func, tool_call))
        except BaseException as exc:  # noqa: BLE001 - re-raised in the waiting caller.
            outcome = (False, exc)
        self._result.put(outcome)
        if self._completed is not None:
            self._completed.put(self)

    def wait(self, timeout: Optional[float]) -> bool:
        """Wait up to ``timeout`` seconds; True when the call has finished."""
        self._thread.join(timeout)
        return not self._thread.is_alive()

    def result(self) -> Any:
        ok, payload = self._result.get_nowait()
        if ok:
            return payload
        raise payload


def _tool_log_timestamp() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _tool_error_preview(result_str: str) -> Optional[str]:
    """Extract a short error message from a failed tool result for the evidence panel."""
    try:
        parsed = json.loads(result_str)
    except (TypeError, ValueError, json.JSONDecodeError):
        return None
    if not isinstance(parsed, dict):
        return None
    for key in ("error", "message", "detail"):
        value = parsed.get(key)
        if value:
            text = str(value).strip()
            if text:
                return text[:200]
    return None


def _execute_tools(
    tool_calls,
    tool_registry: ToolRegistry,
    step: int,
    progress_callback: Optional[Callable],
    tool_calls_log: List[Dict[str, Any]],
    non_retriable_tool_results: Optional[Dict[str, str]] = None,
    tool_wait_timeout_seconds: Optional[float] = None,
    stock_scope: Optional[StockScope] = None,
) -> List[Dict[str, Any]]:
    """Execute one or more tool calls, returning ordered result dicts.

    Single tools run inline; multiple tools run in parallel threads.
    """

    def _exec_single(tc_item):
        return execute_runner_tool_call(
            tool_call=tc_item,
            tool_registry=tool_registry,
            stock_scope=stock_scope,
            non_retriable_tool_results=non_retriable_tool_results,
        )

    results: List[Dict[str, Any]] = []

    if len(tool_calls) == 1:
        tc = tool_calls[0]
        if progress_callback:
            progress_callback(stream_event("tool_start", step=step, tool=tc.name))
        if tool_wait_timeout_seconds and tool_wait_timeout_seconds > 0:
            call = _BoundedToolCall(_exec_single, tc, name=f"agent-tool:{tc.name}")
            if call.wait(tool_wait_timeout_seconds):
                _, result_str, success, dur, cached, guard_result = call.result()
            else:
                timeout_label = f"{tool_wait_timeout_seconds:.2f}s"
                logger.warning(
                    "Tool '%s' timed out after %s at step %d; abandoning the call — "
                    "it keeps running on a daemon thread and its result is discarded",
                    tc.name,
                    timeout_label,
                    step,
                )
                result_str = json.dumps({
                    "error": f"Tool execution timed out after {timeout_label}",
                    "timeout": True,
                })
                success = False
                dur = round(tool_wait_timeout_seconds, 2)
                cached = False
                guard_result = None
        else:
            _, result_str, success, dur, cached, guard_result = _exec_single(tc)
        if progress_callback:
            progress_callback(stream_event("tool_done", step=step, tool=tc.name, success=success, duration=dur))
        result_str = _maybe_emit_action_event(
            tc, result_str, progress_callback, step, tool_registry
        )
        log_entry = {
            "step": step, "tool": tc.name, "arguments": tc.arguments,
            "success": success, "duration": dur, "result_length": len(result_str),
            "cached": cached, "timestamp": _tool_log_timestamp(),
        }
        if not success:
            error_preview = _tool_error_preview(result_str)
            if error_preview:
                log_entry["error"] = error_preview
        if tool_wait_timeout_seconds and tool_wait_timeout_seconds > 0 and not success:
            try:
                if json.loads(result_str).get("timeout") is True:
                    log_entry["timeout"] = True
            except (TypeError, ValueError, json.JSONDecodeError):
                pass
        if guard_result is not None:
            log_entry.update({
                "guarded": True,
                "expected_stock_code": guard_result.get("expected_stock_code"),
                "requested_stock_code": guard_result.get("requested_stock_code"),
                "allowed_stock_codes": guard_result.get("allowed_stock_codes", []),
            })
        tool_calls_log.append(log_entry)
        results.append({"tc": tc, "result_str": result_str})
    else:
        for tc in tool_calls:
            if progress_callback:
                progress_callback(stream_event("tool_start", step=step, tool=tc.name))

        has_timeout = bool(tool_wait_timeout_seconds and tool_wait_timeout_seconds > 0)
        finished: "Queue[_BoundedToolCall]" = Queue()
        pending = [
            _BoundedToolCall(_exec_single, tc, name=f"agent-tool:{tc.name}", completed=finished)
            for tc in tool_calls
        ]
        deadline = time.monotonic() + tool_wait_timeout_seconds if has_timeout else None

        while pending:
            remaining = None if deadline is None else deadline - time.monotonic()
            if remaining is not None and remaining <= 0:
                break
            try:
                done = finished.get(timeout=remaining)
            except Empty:
                break
            pending.remove(done)
            tc_item, result_str, success, dur, cached, guard_result = done.result()
            if progress_callback:
                progress_callback(stream_event("tool_done", step=step, tool=tc_item.name, success=success, duration=dur))
            result_str = _maybe_emit_action_event(
                tc_item, result_str, progress_callback, step, tool_registry
            )
            log_entry = {
                "step": step, "tool": tc_item.name, "arguments": tc_item.arguments,
                "success": success, "duration": dur, "result_length": len(result_str),
                "cached": cached, "timestamp": _tool_log_timestamp(),
            }
            if not success:
                error_preview = _tool_error_preview(result_str)
                if error_preview:
                    log_entry["error"] = error_preview
            if guard_result is not None:
                log_entry.update({
                    "guarded": True,
                    "expected_stock_code": guard_result.get("expected_stock_code"),
                    "requested_stock_code": guard_result.get("requested_stock_code"),
                    "allowed_stock_codes": guard_result.get("allowed_stock_codes", []),
                })
            tool_calls_log.append(log_entry)
            results.append({"tc": tc_item, "result_str": result_str})

        if pending:
            timeout_label = f"{tool_wait_timeout_seconds:.2f}s"
            logger.warning(
                "Tool batch timed out after %s at step %d; abandoning %d call(s) — "
                "they keep running on daemon threads and their results are discarded",
                timeout_label,
                step,
                len(pending),
            )
            for call in pending:
                tc_item = call.tool_call
                result_str = json.dumps({
                    "error": f"Tool execution timed out after {timeout_label}",
                    "timeout": True,
                })
                if progress_callback:
                    progress_callback(stream_event(
                        "tool_done",
                        step=step,
                        tool=tc_item.name,
                        success=False,
                        duration=round(tool_wait_timeout_seconds or 0.0, 2),
                    ))
                tool_calls_log.append({
                    "step": step,
                    "tool": tc_item.name,
                    "arguments": tc_item.arguments,
                    "success": False,
                    "duration": round(tool_wait_timeout_seconds or 0.0, 2),
                    "result_length": len(result_str),
                    "cached": False,
                    "timeout": True,
                    "error": f"Tool execution timed out after {timeout_label}",
                    "timestamp": _tool_log_timestamp(),
                })
                results.append({"tc": tc_item, "result_str": result_str})

    return results
