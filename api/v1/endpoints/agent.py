# -*- coding: utf-8 -*-
"""
Agent API endpoints.
"""

import asyncio
import base64
import json
import logging
import math
import threading
import uuid
from contextlib import suppress
from datetime import datetime
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from starlette.background import BackgroundTask
from pydantic import AliasChoices, BaseModel, ConfigDict, Field

from api.deps import get_agent_chat_session_service
from api.v1.errors import api_error
from api.v1.schemas.system_config import AgentBackendStatusResponse
from src.config import get_config
from src.services.agent_chat_session_service import AgentChatSessionService
from src.services.agent_model_service import list_agent_model_deployments
from src.services.chat_image_context import (
    ImageContextError,
    VisionNotConfiguredError,
    build_image_context,
)
from src.services.image_stock_extractor import ALLOWED_MIME, _verify_image_magic_bytes

# Tool name -> Chinese display name mapping
TOOL_DISPLAY_NAMES: Dict[str, str] = {
    "get_realtime_quote":         "获取实时行情",
    "get_daily_history":          "获取历史K线",
    "get_chip_distribution":      "分析筹码分布",
    "get_analysis_context":       "获取分析上下文",
    "get_stock_info":             "获取股票基本面",
    "get_capital_flow":           "分析主力资金流",
    "get_portfolio_snapshot":     "获取持仓快照",
    "search_stock_news":          "搜索股票新闻",
    "search_comprehensive_intel": "搜索综合情报",
    "analyze_trend":              "分析技术趋势",
    "calculate_ma":               "计算均线系统",
    "get_volume_analysis":        "分析量能变化",
    "analyze_pattern":            "识别K线形态",
    "get_market_indices":         "获取市场指数",
    "get_sector_rankings":        "分析行业板块",
    "get_skill_backtest_summary": "获取技能回测概览",
    "get_strategy_backtest_summary": "获取策略回测概览",
    "get_stock_backtest_summary": "获取个股回测数据",
    "propose_alert_rule_change": "生成告警规则提案",
    "propose_portfolio_trade": "生成持仓录入提案",
    "propose_portfolio_trade_delete": "生成删除持仓交易提案",
    "propose_portfolio_ledger_entry": "生成持仓流水提案",
    "propose_portfolio_account_change": "生成持仓账户提案",
    "propose_signal_change": "生成决策信号提案",
    "propose_paper_reset": "生成模拟盘重置提案",
    # Site write proposals (Task 13).
    "propose_history_deletion": "生成历史删除提案",
    "propose_intelligence_source_change": "生成情报源提案",
    "propose_config_update": "生成配置修改提案",
    "propose_scheduler_run": "生成调度执行提案",
    "propose_notification_test": "生成通知测试提案",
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
    "get_scheduled_tasks_view": "读取定时任务与监控计划",
    "create_scheduled_task": "创建定时任务",
    "update_scheduled_task": "修改定时任务",
    "set_scheduled_task_enabled": "启停定时任务",
    "run_scheduled_task_now": "执行定时任务",
    "propose_scheduled_task_delete": "生成定时任务删除提案",
}

logger = logging.getLogger(__name__)

router = APIRouter()

_ACTIVE_AGENT_STREAMS: Dict[str, threading.Event] = {}
_ACTIVE_AGENT_STREAMS_LOCK = threading.Lock()
_ACTIVE_RESEARCH: Dict[str, threading.Event] = {}
_ACTIVE_RESEARCH_LOCK = threading.Lock()

# 两个后端都能被 /chat/stream/{request_id}/cancel 取消：codex 把取消转成 turn
# interrupt，litellm 由 run_agent_loop 在 step 边界和流式 chunk 之间检查同一个
# event。注册表因此按 request_id 记所有在跑的 SSE，而不只是 codex 的。


class ChatRequest(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    # 只贴图不打字是受支持的一轮（设计 §6）：message 不能必填，否则那种请求会被 pydantic
    # 回 422 `Field required`——同一种输入问题在这里变成另一种形状。空白消息由
    # `_resolve_image_message` 显式拒成 400（见那里的 empty_message）。
    message: str = ""
    session_id: Optional[str] = None
    request_id: Optional[str] = Field(default=None, min_length=1, max_length=64)
    skills: Optional[List[str]] = Field(
        default=None,
        validation_alias=AliasChoices("skills", "strategies"),
    )
    context: Optional[Dict[str, Any]] = None  # Previous analysis context for data reuse
    # 重试/重新生成：先移除该 assistant 消息及其前一条 user 消息，再执行本轮替换。
    replace_assistant_message_id: Optional[int] = Field(default=None, ge=1)
    # 编辑并重发：移除该 user 消息及之后的所有消息，再执行本轮；用于真正替换旧回合。
    replace_user_message_id: Optional[int] = Field(default=None, ge=1)

    # 贴图：base64 + mime 成对出现。二进制不落盘，只在当轮转成文本注入（见设计文档 §2/§5）。
    # 成对校验刻意放在 _resolve_image_message 里而不是 model_validator：那样所有图片问题
    # 都是同一套 400 + 明确 message，而不是"成对错误回 422、其余回 400"。
    image_base64: Optional[str] = None
    image_mime: Optional[str] = None

    @property
    def effective_skills(self) -> Optional[List[str]]:
        """Return skill ids from the unified request shape."""
        return self.skills


# 聊天请求体是 JSON 且还带会话上下文，base64 会放大 ~1.33 倍，因此上限比提取接口的 5MB 窄。
CHAT_IMAGE_MAX_BYTES = 2 * 1024 * 1024


def _resolve_image_message(request: ChatRequest) -> str:
    """Return the message to hand to the agent, with image context injected when present.

    校验失败 → 400（参数问题）；视觉失败 → 503（所需依赖不可用）。**不降级成"看不到图也照样
    回答"**：那种回答既无用又会伪装成成功（见设计文档 §8）。
    """
    # message 放宽成可选之后，这里补回"必须有内容"：没有图就必须有话。放在图片字段校验
    # 之前是刻意的——这样"空消息"永远是 400 + 明确文案，而不是 422 或别的形状。
    if not request.image_base64 and not request.message.strip():
        raise api_error(400, "empty_message", "消息不能为空")

    if not request.image_base64 and not request.image_mime:
        return request.message
    if bool(request.image_base64) != bool(request.image_mime):
        raise api_error(400, "invalid_image", "image_base64 与 image_mime 必须同时提供")

    mime = str(request.image_mime or "").strip().lower()
    if mime not in ALLOWED_MIME:
        raise api_error(
            400,
            "invalid_image",
            f"不支持的图片类型：{mime or '(空)'}；支持 {', '.join(sorted(ALLOWED_MIME))}",
        )

    try:
        raw = base64.b64decode(request.image_base64, validate=True)
    except Exception as exc:
        raise api_error(400, "invalid_image", f"图片数据不是合法 base64：{exc}") from exc

    if len(raw) > CHAT_IMAGE_MAX_BYTES:
        # 向上取整到 0.1MB：截断成 KB 时，比上限多 1 字节的图会显示「2048KB，上限 2MB」，
        # 用户看到的数字正好等于你告诉他"超过了"的那个上限。
        over_mb = math.ceil(len(raw) / 1024 / 1024 * 10) / 10
        raise api_error(400, "invalid_image", f"图片过大（{over_mb:.1f}MB），上限 2MB")

    try:
        _verify_image_magic_bytes(raw, mime)
    except Exception as exc:
        raise api_error(400, "invalid_image", f"图片内容与声明的类型不符：{exc}") from exc

    try:
        block = build_image_context(request.image_base64, mime, request.message)
    except VisionNotConfiguredError as exc:
        # 子类必须先接：它的成因（没配 VISION_MODEL）不是"重试/换图"能解决的，
        # 给用户"稍后重试"只会让他白试。文案同样固定，不带任何上游文本。
        logger.warning("chat image request rejected: 503 vision_not_configured")
        raise api_error(
            503, "vision_not_configured", "未配置可用的视觉模型，请在设置页配置后重试"
        ) from exc
    except ImageContextError as exc:
        # 上游异常原文只由 build_image_context 打一条**脱敏**日志。脱敏器抹掉的是 provider
        # 在错误体里**回显的请求内容**——那里面常常整段带着 base64 图片本身，而设计 §2 的
        # "不落盘"承诺覆盖日志；而异常类型、状态码、主机名、api_base、模型名是**刻意保留**
        # 的诊断信息（排查失败要看它们，测试也钉着 api_base 仍在日志里）。这一层不再重复打
        # 原文，只记"这次失败被映射成哪个固定错误码"——否则同一次失败会留下两行几乎一样的
        # WARNING。
        # 另外，上游文本也绝不能进 body：超时类文本会被前端 error.ts 的关键词分类器判成
        # "连接上游服务超时"，把用户引向网络/代理设置——而他的图根本没被读到。
        logger.warning("chat image request rejected: 503 image_unreadable")
        raise api_error(503, "image_unreadable", "图片未能读取，请稍后重试或换一张图") from exc

    # 注入块在前、用户原话在后：模型先读图，再对着问题回答。
    return f"{block}\n{request.message}"


def _build_agent_chat_context(request: ChatRequest, config, skills: Optional[List[str]]) -> Dict[str, Any]:
    """Build the shared context contract for regular and streaming Agent Chat."""
    context = dict(request.context or {})
    context.pop("skills", None)
    context.pop("strategies", None)
    if skills is not None:
        context["skills"] = skills
    report_language = context.get("report_language")
    if report_language is None or (isinstance(report_language, str) and not report_language.strip()):
        context["report_language"] = config.report_language
    return context


class ChatResponse(BaseModel):
    success: bool
    content: str
    session_id: str
    error: Optional[str] = None


class SkillInfo(BaseModel):
    id: str
    name: str
    description: str

class SkillsResponse(BaseModel):
    skills: List[SkillInfo]
    default_skill_id: str = ""


class StrategiesResponse(BaseModel):
    strategies: List[SkillInfo]
    default_strategy_id: str = ""


class AgentModelDeployment(BaseModel):
    deployment_id: str
    model: str
    provider: str
    source: str
    api_base: Optional[str] = None
    deployment_name: Optional[str] = None
    is_primary: bool = False
    is_fallback: bool = False


class AgentModelsResponse(BaseModel):
    models: List[AgentModelDeployment]


@router.get("/models", response_model=AgentModelsResponse)
async def get_agent_models():
    """Get configured Agent model deployments for frontend selection."""
    config = get_config()
    from src.agent.agent_backend import AgentBackendConfigError, resolve_agent_backend_id

    try:
        selected_backend = resolve_agent_backend_id(config)
    except AgentBackendConfigError:
        return AgentModelsResponse(models=[])
    if selected_backend == "codex_app_server":
        return AgentModelsResponse(models=[])
    return AgentModelsResponse(
        models=[AgentModelDeployment(**item) for item in list_agent_model_deployments(config)]
    )


@router.get("/status", response_model=AgentBackendStatusResponse)
async def get_agent_status():
    """Return the current effective Chat backend status for the Chat page."""
    payload = await asyncio.to_thread(_get_agent_chat_status, get_config())
    return _agent_status_response(payload)


def _agent_status_response(payload: Dict[str, Any]) -> AgentBackendStatusResponse:
    return AgentBackendStatusResponse(
        backend=payload["backend"],
        available=payload["available"],
        experimental=payload["experimental"],
        version=payload.get("version"),
        error_code=payload.get("error_code"),
        message=payload.get("message"),
    )


def _build_skills_response(config) -> SkillsResponse:
    from src.agent.factory import get_skill_manager
    from src.agent.skills.defaults import get_primary_default_skill_id

    skill_manager = get_skill_manager(config)
    available_skills = sorted(
        [
            skill
            for skill in skill_manager.list_skills()
            if getattr(skill, "user_invocable", True)
        ],
        key=lambda skill: (
            int(getattr(skill, "default_priority", 100)),
            skill.display_name,
            skill.name,
        ),
    )
    skills = [
        SkillInfo(id=skill.name, name=skill.display_name, description=skill.description)
        for skill in available_skills
    ]
    return SkillsResponse(
        skills=skills,
        default_skill_id=get_primary_default_skill_id(available_skills),
    )


@router.get("/skills", response_model=SkillsResponse)
async def get_skills():
    """
    Get available agent strategy skills.
    """
    return _build_skills_response(get_config())


_THINKING_STEPS_LIMIT = 200
_EVIDENCE_TOOL_LIMIT = 100
_EVIDENCE_TEXT_LIMIT = 240
_SENSITIVE_ARGUMENT_KEYS = (
    "password",
    "passwd",
    "secret",
    "token",
    "api_key",
    "apikey",
    "authorization",
    "cookie",
    "credential",
)
FEEDBACK_REASON_CODES = (
    "wrong_data",
    "outdated_data",
    "missing_data",
    "wrong_analysis",
    "misunderstood",
    "tool_error",
    "too_slow",
    "other",
)
FEEDBACK_COMMENT_MAX_CHARS = 500

_NON_THINKING_EVENT_TYPES = frozenset({
    "accepted",
    "content_delta",
    "done",
    "error",
    "action_proposal",
    "action_executed",
    "action_task",
})


def _coerce_positive_int(value: Any) -> Optional[int]:
    if value is None or isinstance(value, bool):
        return None
    try:
        number = int(value)
    except (TypeError, ValueError):
        return None
    return number if number > 0 else None


def _coerce_non_negative_int(value: Any) -> int:
    if value is None or isinstance(value, bool):
        return 0
    try:
        return max(0, int(value))
    except (TypeError, ValueError):
        return 0


def _resolve_skill_display_names(config, skills: Optional[List[str]]) -> List[str]:
    skill_ids = [str(item).strip() for item in (skills or []) if str(item).strip()]
    if not skill_ids:
        return []
    from src.agent.factory import get_skill_manager

    try:
        skill_manager = get_skill_manager(config)
        display_by_id = {}
        for skill in skill_manager.list_skills():
            skill_id = str(getattr(skill, "name", "") or "").strip()
            if not skill_id:
                continue
            display_by_id[skill_id] = str(
                getattr(skill, "display_name", "") or skill_id
            ).strip() or skill_id
    except Exception as exc:
        logger.warning("Agent chat skill display name lookup failed: %s", exc)
        display_by_id = {}
    return [display_by_id.get(skill_id, skill_id) for skill_id in skill_ids]


def _truncate_evidence_text(value: Any, limit: int = _EVIDENCE_TEXT_LIMIT) -> str:
    text = " ".join(str(value or "").split())
    if len(text) <= limit:
        return text
    return text[: max(0, limit - 1)].rstrip() + "…"


def _redact_evidence_value(value: Any, *, depth: int = 0) -> Any:
    if depth > 4:
        return "…"
    if isinstance(value, dict):
        redacted: Dict[str, Any] = {}
        for key, item in list(value.items())[:40]:
            key_text = str(key)
            lowered = key_text.lower()
            if any(marker in lowered for marker in _SENSITIVE_ARGUMENT_KEYS):
                redacted[key_text] = "[已脱敏]"
            else:
                redacted[key_text] = _redact_evidence_value(item, depth=depth + 1)
        return redacted
    if isinstance(value, list):
        return [_redact_evidence_value(item, depth=depth + 1) for item in value[:20]]
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    return str(value)


def _evidence_arguments_preview(entry: Dict[str, Any]) -> str:
    if entry.get("arguments_summary") is not None:
        return _truncate_evidence_text(entry.get("arguments_summary"))
    arguments = entry.get("arguments")
    if arguments is None:
        return ""
    try:
        sanitized = _redact_evidence_value(arguments)
        if isinstance(sanitized, (dict, list)):
            text = json.dumps(sanitized, ensure_ascii=False, default=str)
        else:
            text = str(sanitized)
    except Exception:
        text = str(arguments)
    return _truncate_evidence_text(text)


def _evidence_duration(value: Any) -> Optional[float]:
    if isinstance(value, bool) or value is None:
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if number < 0:
        return None
    return round(number, 2)


def _build_evidence(
    result: Any,
    events: Optional[List[dict]] = None,
    *,
    generated_at: Optional[str] = None,
) -> Dict[str, Any]:
    """Build structured answer evidence from tool call logs and pipeline events."""
    timestamp = generated_at or datetime.now().astimezone().isoformat(timespec="seconds")
    tools: List[Dict[str, Any]] = []
    gaps: List[Dict[str, Any]] = []
    raw_log = getattr(result, "tool_calls_log", None) or []
    if not isinstance(raw_log, (list, tuple)):
        raw_log = []
    for entry in list(raw_log)[:_EVIDENCE_TOOL_LIMIT]:
        if not isinstance(entry, dict):
            continue
        tool = str(entry.get("tool") or entry.get("name") or "").strip()
        if not tool:
            continue
        display_name = TOOL_DISPLAY_NAMES.get(tool, tool)
        success = entry.get("success") is not False
        timeout = bool(entry.get("timeout"))
        error = str(entry.get("error") or "").strip()
        item: Dict[str, Any] = {
            "step": _coerce_non_negative_int(entry.get("step")),
            "tool": tool,
            "display_name": display_name,
            "arguments": _evidence_arguments_preview(entry),
            "success": success,
            "duration": _evidence_duration(entry.get("duration")),
            "cached": bool(entry.get("cached")),
            "timestamp": str(entry.get("timestamp") or timestamp),
        }
        if timeout:
            item["timeout"] = True
        if error:
            item["error"] = _truncate_evidence_text(error)
        if entry.get("guarded"):
            item["guarded"] = True
        tools.append(item)
        if not success:
            gaps.append({
                "type": "tool_timeout" if timeout else "tool_failed",
                "tool": tool,
                "display_name": display_name,
                "message": _truncate_evidence_text(
                    error
                    or ("工具调用超时，相关数据可能缺失" if timeout else "工具调用失败，相关数据可能缺失")
                ),
            })

    for event in events or []:
        if not isinstance(event, dict):
            continue
        event_type = str(event.get("type") or "")
        if event_type == "pipeline_timeout":
            gaps.append({
                "type": "pipeline_timeout",
                "message": _truncate_evidence_text(
                    event.get("message") or "分析超时，部分数据未能在预算内获取"
                ),
            })
        elif event_type == "pipeline_budget_skipped":
            gaps.append({
                "type": "pipeline_budget_skipped",
                "message": _truncate_evidence_text(
                    event.get("message") or "预算不足，部分分析阶段未执行"
                ),
            })
        elif event_type == "stage_done":
            status = str(event.get("status") or "").strip().lower()
            if status and status not in {"success", "completed", "done", "ok"}:
                gaps.append({
                    "type": "stage_failed",
                    "stage": str(event.get("stage") or ""),
                    "message": _truncate_evidence_text(
                        event.get("message") or event.get("summary") or "部分分析阶段未成功"
                    ),
                })

    return {
        "generated_at": timestamp,
        "tools": tools,
        "data_gaps": gaps[:50],
    }


def _build_turn_metadata(
    config,
    skills: Optional[List[str]],
    result: Any,
    *,
    backend_id: str,
    events: Optional[List[dict]] = None,
) -> tuple[Dict[str, Any], Dict[str, Any]]:
    """Build persisted snake_case metadata for the user and assistant messages."""
    skill_ids = [str(item) for item in (skills or [])]
    skill_names = _resolve_skill_display_names(config, skill_ids)
    user_metadata: Dict[str, Any] = {
        "skills": skill_ids,
        "skill_names": skill_names,
    }
    assistant_metadata: Dict[str, Any] = {
        "skills": skill_ids,
        "skill_names": skill_names,
    }

    backend = str(getattr(result, "backend", "") or backend_id or "").strip()
    if backend:
        assistant_metadata["backend"] = backend
    model = str(getattr(result, "model", "") or "").strip()
    if model:
        assistant_metadata["model"] = model
    provider = str(getattr(result, "provider", "") or "").strip()
    if provider:
        assistant_metadata["provider"] = provider
    total_steps = _coerce_non_negative_int(getattr(result, "total_steps", None))
    if total_steps:
        assistant_metadata["total_steps"] = total_steps
    total_tokens = _coerce_non_negative_int(getattr(result, "total_tokens", None))
    if total_tokens:
        assistant_metadata["total_tokens"] = total_tokens

    if events is not None:
        raw_events = [event for event in events if isinstance(event, dict)]
        assistant_metadata["thinking_steps"] = [
            event for event in raw_events
            if event.get("type") not in _NON_THINKING_EVENT_TYPES
        ][-_THINKING_STEPS_LIMIT:]
        assistant_metadata["action_proposals"] = [
            event for event in raw_events if event.get("type") == "action_proposal"
        ]
        assistant_metadata["action_executions"] = [
            event for event in raw_events if event.get("type") == "action_executed"
        ]
        assistant_metadata["action_tasks"] = [
            event for event in raw_events if event.get("type") == "action_task"
        ]

    evidence = _build_evidence(result, events)
    if evidence["tools"] or evidence["data_gaps"]:
        assistant_metadata["evidence"] = evidence

    return user_metadata, assistant_metadata


def _persist_turn_metadata(
    session_service: AgentChatSessionService,
    *,
    session_id: str,
    turn: Any,
    result: Any,
    config,
    skills: Optional[List[str]],
    backend_id: str,
    context: Optional[Dict[str, Any]],
    events: Optional[List[dict]] = None,
) -> Optional[Dict[str, Any]]:
    """Best-effort persistence of active stock and per-message rich metadata."""
    try:
        if context is not None:
            session_service.record_active_stock(session_id, context)

        user_message_id = _coerce_positive_int(
            getattr(result, "user_message_id", None)
        ) or _coerce_positive_int(getattr(turn, "user_message_id", None))
        assistant_message_id = _coerce_positive_int(
            getattr(result, "assistant_message_id", None)
        )
        if not user_message_id and not assistant_message_id:
            return None

        user_metadata, assistant_metadata = _build_turn_metadata(
            config,
            skills,
            result,
            backend_id=backend_id,
            events=events,
        )
        if user_message_id:
            session_service.save_message_metadata(
                session_id, user_message_id, user_metadata
            )
        if assistant_message_id:
            session_service.save_message_metadata(
                session_id, assistant_message_id, assistant_metadata
            )
        return assistant_metadata
    except Exception as exc:
        logger.warning(
            "Agent chat metadata persistence failed for session %s: %s",
            session_id,
            exc,
        )
        return None


@router.get("/strategies", response_model=StrategiesResponse, include_in_schema=False)
async def get_strategies():
    """Compatibility alias for legacy clients."""
    payload = _build_skills_response(get_config())
    return StrategiesResponse(
        strategies=payload.skills,
        default_strategy_id=payload.default_skill_id,
    )

@router.post("/chat", response_model=ChatResponse)
async def agent_chat(
    request: ChatRequest,
    session_service: AgentChatSessionService = Depends(get_agent_chat_session_service),
):
    """
    Chat with the AI Agent without progress events.

    Codex Agent callers must use ``/chat/stream``, which provides progress
    events and request cancellation. The default LiteLLM Agent keeps this
    endpoint's existing behavior.
    """
    config = get_config()
    backend_id = _select_agent_chat_backend(config)
    if backend_id == "codex_app_server":
        raise HTTPException(
            status_code=400,
            detail={
                "error": "capability_unsupported",
                "message": "Codex Agent requires the Chat interface with progress and stop support",
            },
        )
    
    session_id = request.session_id or str(uuid.uuid4())

    # 必须在下面那个兜底 except Exception 之前：HTTPException 也是 Exception，
    # 放进 try 里会被统一改写成 500，400/503 就永远传不出去。
    message_text = await asyncio.to_thread(_resolve_image_message, request)

    try:
        skill_selection = session_service.resolve_skill_selection(
            config,
            session_id,
            request.effective_skills,
        )
        skills = skill_selection.effective_skill_ids
        selected_skill_ids = skill_selection.selected_skill_ids_update
        executor = _build_executor(config, skills or None)

        ctx = _build_agent_chat_context(request, config, skills)

        if request.replace_user_message_id:
            try:
                await asyncio.to_thread(
                    session_service.delete_messages_from_user_for_replacement,
                    session_id,
                    request.replace_user_message_id,
                )
            except Exception as exc:
                logger.warning(
                    "Agent chat edit replacement failed for session %s: %s",
                    session_id,
                    exc,
                )
        elif request.replace_assistant_message_id:
            try:
                await asyncio.to_thread(
                    session_service.delete_turn_for_replacement,
                    session_id,
                    request.replace_assistant_message_id,
                )
            except Exception as exc:
                logger.warning(
                    "Agent chat turn replacement failed for session %s: %s",
                    session_id,
                    exc,
                )

        # Offload the blocking call to a thread to avoid blocking the event loop.
        loop = asyncio.get_running_loop()
        result = await loop.run_in_executor(
            None,
            lambda: executor.chat(message=message_text, session_id=session_id,
                                  context=ctx, selected_skill_ids=selected_skill_ids),
        )

        _persist_turn_metadata(
            session_service,
            session_id=session_id,
            turn=None,
            result=result,
            config=config,
            skills=skills,
            backend_id=backend_id,
            context=ctx,
        )
        _schedule_context_prewarm(executor, config, session_id, bool(result.success))

        return ChatResponse(
            success=result.success,
            content=result.content,
            session_id=session_id,
            error=result.error,
        )
            
    except Exception as e:
        logger.exception("Agent chat API failed")
        raise HTTPException(
            status_code=500,
            detail={"error": "internal_error", "message": "服务器内部错误"},
        )


class SessionItem(BaseModel):
    session_id: str
    title: str
    message_count: int
    created_at: Optional[str] = None
    last_active: Optional[str] = None
    pinned: bool = False
    custom_title: Optional[str] = None
    match_snippet: Optional[str] = None
    match_message_id: Optional[int] = None
    match_role: Optional[str] = None

class SessionsResponse(BaseModel):
    sessions: List[SessionItem]

class SessionStateResponse(BaseModel):
    selected_skill_ids: Optional[List[str]]
    active_stock: Optional[Dict[str, str]] = None

class SessionUpdateRequest(BaseModel):
    title: Optional[str] = Field(default=None, max_length=120)
    pinned: Optional[bool] = None

class SessionMessagesResponse(BaseModel):
    session_id: str
    messages: List[Dict[str, Any]]
    session_state: SessionStateResponse


class AgentMemoryCreateRequest(BaseModel):
    category: str = "preference"
    content: str = Field(..., min_length=1, max_length=500)


class AgentMemoryUpdateRequest(BaseModel):
    category: Optional[str] = None
    content: Optional[str] = Field(default=None, min_length=1, max_length=500)


class AgentMessageFeedbackRequest(BaseModel):
    rating: str
    reason_code: Optional[str] = None
    comment: Optional[str] = Field(default=None, max_length=FEEDBACK_COMMENT_MAX_CHARS)


@router.get("/chat/sessions", response_model=SessionsResponse)
async def list_chat_sessions(
    limit: int = 50,
    user_id: Optional[str] = None,
    q: Optional[str] = None,
    session_service: AgentChatSessionService = Depends(get_agent_chat_session_service),
):
    """获取聊天会话列表

    Args:
        limit: Maximum number of sessions to return.
        user_id: Optional platform-prefixed user identifier for session
            isolation.  When provided, only sessions whose session_id
            starts with this prefix are returned.  The value must
            include the platform prefix, e.g. ``telegram_12345``,
            ``feishu_ou_abc``.
        q: Optional case-insensitive substring filter on title, session id, or
            message content. Matching sessions include match_message_id,
            match_role, and match_snippet for jump-to-message navigation.
    """
    sessions = session_service.list_sessions(limit, user_id, query=q)
    return SessionsResponse(sessions=sessions)


@router.patch("/chat/sessions/{session_id}")
async def update_chat_session(
    session_id: str,
    request: SessionUpdateRequest,
    session_service: AgentChatSessionService = Depends(get_agent_chat_session_service),
):
    """Update a session's custom title or pinned state."""
    provided_fields = request.model_fields_set
    meta = session_service.update_session(
        session_id,
        title_provided="title" in provided_fields,
        title=request.title,
        pinned_provided="pinned" in provided_fields,
        pinned=request.pinned,
    )
    return {
        "session_id": session_id,
        "custom_title": meta.get("custom_title"),
        "pinned": bool(meta.get("pinned")),
    }


@router.get("/chat/sessions/{session_id}", response_model=SessionMessagesResponse)
async def get_chat_session_messages(
    session_id: str,
    limit: int = 100,
    anchor_message_id: Optional[int] = Query(default=None, ge=1),
    session_service: AgentChatSessionService = Depends(get_agent_chat_session_service),
):
    """获取单个会话最近的 limit 条消息（按时间正序）

    传入 anchor_message_id 时返回以该消息为中心的上下文窗口，用于定位搜索
    命中的早期消息；锚点不存在时回退到最新消息。
    """
    detail = session_service.get_session_detail(
        session_id,
        limit,
        anchor_message_id=anchor_message_id,
    )
    return SessionMessagesResponse(
        session_id=session_id,
        messages=detail.messages,
        session_state=SessionStateResponse(
            selected_skill_ids=detail.selected_skill_ids,
            active_stock=detail.active_stock,
        ),
    )


@router.delete("/chat/sessions/{session_id}")
async def delete_chat_session(
    session_id: str,
    session_service: AgentChatSessionService = Depends(get_agent_chat_session_service),
):
    """删除指定会话"""
    count = session_service.delete_session(session_id)
    return {"deleted": count}


@router.get("/memories")
async def list_agent_memories():
    """List the user's long-term Ask-stock memories."""
    from src.services.agent_memory_service import MAX_MEMORY_ITEMS, AgentMemoryService

    items = AgentMemoryService().list_memories()
    return {"status": "ok", "items": items, "max_items": MAX_MEMORY_ITEMS}


@router.post("/memories")
async def create_agent_memory(request: AgentMemoryCreateRequest):
    """Create one long-term preference or common-context memory."""
    from src.services.agent_memory_service import (
        AgentMemoryService,
        AgentMemoryValidationError,
    )

    try:
        memory = AgentMemoryService().create_memory(
            category=request.category,
            content=request.content,
        )
    except AgentMemoryValidationError as exc:
        raise api_error(400, "invalid_agent_memory", str(exc))
    return {"status": "ok", "memory": memory}


@router.patch("/memories/{memory_id}")
async def update_agent_memory(memory_id: int, request: AgentMemoryUpdateRequest):
    """Edit one long-term memory."""
    from src.services.agent_memory_service import (
        AgentMemoryService,
        AgentMemoryValidationError,
    )

    try:
        memory = AgentMemoryService().update_memory(
            memory_id,
            category=request.category if "category" in request.model_fields_set else None,
            content=request.content if "content" in request.model_fields_set else None,
        )
    except KeyError:
        raise api_error(404, "agent_memory_not_found", "长期记忆不存在")
    except AgentMemoryValidationError as exc:
        raise api_error(400, "invalid_agent_memory", str(exc))
    return {"status": "ok", "memory": memory}


@router.delete("/memories/{memory_id}")
async def delete_agent_memory(memory_id: int):
    """Delete one long-term memory."""
    from src.services.agent_memory_service import AgentMemoryService

    deleted = AgentMemoryService().delete_memory(memory_id)
    if not deleted:
        raise api_error(404, "agent_memory_not_found", "长期记忆不存在")
    return {"status": "ok", "deleted": 1}


@router.delete("/memories")
async def clear_agent_memories(category: Optional[str] = None):
    """Clear all long-term memories (optionally only one category)."""
    from src.services.agent_memory_service import (
        AgentMemoryService,
        AgentMemoryValidationError,
    )

    try:
        deleted = AgentMemoryService().clear_memories(category=category)
    except AgentMemoryValidationError as exc:
        raise api_error(400, "invalid_agent_memory", str(exc))
    return {"status": "ok", "deleted": deleted}


@router.put("/messages/{message_id}/feedback")
async def upsert_message_feedback(message_id: int, request: AgentMessageFeedbackRequest):
    """Store thumbs up/down feedback and optional failure attribution for an assistant reply."""
    from src.storage import DatabaseManager

    rating = str(request.rating or "").strip().lower()
    if rating not in {"up", "down"}:
        raise api_error(400, "invalid_feedback", "rating 只支持 up / down")
    reason_code = str(request.reason_code or "").strip().lower() or None
    if rating == "up":
        reason_code = None
    elif reason_code is not None and reason_code not in FEEDBACK_REASON_CODES:
        raise api_error(400, "invalid_feedback", "不支持的失败归因类型")
    comment = str(request.comment or "").strip() or None
    if comment is not None and len(comment) > FEEDBACK_COMMENT_MAX_CHARS:
        raise api_error(
            400,
            "invalid_feedback",
            f"补充说明不能超过 {FEEDBACK_COMMENT_MAX_CHARS} 个字符",
        )

    db = DatabaseManager.get_instance()
    message = db.get_conversation_message_by_id(message_id)
    if message is None:
        raise api_error(404, "message_not_found", "消息不存在")
    if message.get("role") != "assistant":
        raise api_error(400, "invalid_feedback_target", "只能对助手回复进行反馈")
    feedback = db.upsert_agent_message_feedback(
        session_id=str(message["session_id"]),
        message_id=message_id,
        rating=rating,
        reason_code=reason_code,
        comment=comment,
    )
    return {"status": "ok", "feedback": feedback}


@router.delete("/messages/{message_id}/feedback")
async def delete_message_feedback(message_id: int):
    """Remove feedback for one assistant reply."""
    from src.storage import DatabaseManager

    db = DatabaseManager.get_instance()
    deleted = db.delete_agent_message_feedback(message_id)
    return {"status": "ok", "deleted": 1 if deleted else 0}


class SendChatRequest(BaseModel):
    """Request body for sending chat content to notification channels."""

    content: str = Field(..., min_length=1, max_length=50000)
    title: Optional[str] = None


@router.post("/chat/send")
async def send_chat_to_notification(request: SendChatRequest):
    """
    Send chat session content to configured notification channels.
    Uses run_in_executor to avoid blocking the event loop.
    """
    from src.notification import NotificationService

    loop = asyncio.get_running_loop()
    success = await loop.run_in_executor(
        None,
        lambda: NotificationService().send(request.content),
    )
    if not success:
        return {
            "success": False,
            "error": "no_channels",
            "message": "未配置通知渠道，请先在设置中配置",
        }
    return {"success": True}


def _schedule_context_prewarm(executor, config, session_id: str, success: bool) -> None:
    """Warm context compression in the background after a successful turn."""
    if not success:
        return
    adapter = getattr(executor, "context_llm_adapter", None)
    if adapter is None:
        adapter = getattr(executor, "llm_adapter", None)
    if adapter is None:
        return
    try:
        from src.agent.chat_context import schedule_agent_chat_context_prewarm

        schedule_agent_chat_context_prewarm(session_id, adapter, config)
    except Exception as exc:
        logger.warning(
            "Agent chat context prewarm scheduling failed for session %s: %s",
            session_id,
            exc,
        )


def _build_executor(config, skills: Optional[List[str]] = None):
    """Build and return the backend-neutral Chat executor (sync helper)."""
    from src.agent.factory import build_routed_chat_executor

    return build_routed_chat_executor(config, skills=skills)


def _get_agent_chat_status(config) -> Dict[str, Any]:
    from src.services.agent_backend_status_service import AgentBackendStatusService

    return AgentBackendStatusService(config=config).get_status()


def _select_agent_chat_backend(config) -> str:
    """Select the runtime backend without repeating the compatibility probe."""
    from src.services.agent_backend_status_service import evaluate_agent_backend_config

    evaluation = evaluate_agent_backend_config(config)
    if not evaluation["available"]:
        raise HTTPException(
            status_code=400,
            detail={
                "error": evaluation["error_code"],
                "message": evaluation["message"],
            },
        )
    return evaluation["backend"]


# Margin added on top of the runtime budget before the API gives up.  It only
# covers delivering the runtime's own terminal event (plus the runtime's
# cooperative budget check granularity); it is not a second budget.
_STREAM_WAIT_GRACE_SECONDS = 30.0


def _resolve_stream_wait_timeout(executor) -> Optional[float]:
    """Derive the API-side per-event wait limit from the runtime's own budget.

    The pipeline enforces ``agent_orchestrator_timeout_s`` (``AgentChatExecutor``
    hands it to the runner as ``max_wall_clock_seconds``) and emits its own
    terminal event when that budget expires.  A second, hardcoded API-side limit
    races that deadline: under the 600s default a 300s limit fired first, the
    stream emitted "分析超时" and ended, while the worker thread — which this
    deadline does not stop, unlike an explicit user cancel — kept running and
    later persisted an assistant message the user never saw arrive, so reloading
    the session showed a reply out of nowhere.

    The limit therefore follows the same budget plus a small margin, so the
    runtime's own outcome wins whenever it reaches one and the API deadline
    remains only as a backstop for a worker stuck past its own budget.  ``0``
    disables the runtime budget by design on the LiteLLM path; a disabled budget
    leaves nothing to derive a deadline from, so no second limit is imposed —
    the same contract as the Codex branch, where the backend owns the only
    deadline.
    """
    try:
        budget_s = float(getattr(executor, "timeout_seconds", None))
    except (TypeError, ValueError):
        return None
    if not math.isfinite(budget_s) or budget_s <= 0:
        return None
    return budget_s + _STREAM_WAIT_GRACE_SECONDS


async def _run_research_in_background(
    agent,
    question: str,
    context: Optional[Dict[str, Any]],
    *,
    timeout: int,
    cancel_event: Optional[threading.Event] = None,
    progress_callback: Optional[Any] = None,
):
    """Run deep research off the event loop with an internal overall timeout."""
    kwargs: Dict[str, Any] = {"timeout_seconds": timeout}
    if cancel_event is not None:
        kwargs["cancel_event"] = cancel_event
    if progress_callback is not None:
        kwargs["progress_callback"] = progress_callback
    return await asyncio.to_thread(
        agent.research,
        question,
        context,
        **kwargs,
    )


# ============================================================
# Deep research endpoint
# ============================================================

class ResearchRequest(BaseModel):
    question: str
    stock_code: Optional[str] = None
    session_id: Optional[str] = Field(default=None, max_length=100)
    request_id: Optional[str] = Field(default=None, min_length=1, max_length=64)

class ResearchResponse(BaseModel):
    success: bool
    content: str
    sources: List[str] = Field(default_factory=list)
    token_usage: int = 0
    error: Optional[str] = None
    cancelled: bool = False
    request_id: Optional[str] = None
    session_id: Optional[str] = None
    user_message_id: Optional[int] = None
    assistant_message_id: Optional[int] = None

class ResearchCancelResponse(BaseModel):
    accepted: bool
    request_id: str


def _persist_research_turn(
    session_service: AgentChatSessionService,
    *,
    session_id: str,
    question: str,
    report: str,
    sources: List[str],
    token_usage: int,
    stock_code: Optional[str] = None,
) -> tuple[Optional[int], Optional[int]]:
    """Persist a successful Deep Research turn into the chat session."""
    try:
        db = session_service.db
        user_id = db.save_conversation_message(session_id, "user", question)
        assistant_id = db.save_conversation_message(session_id, "assistant", report)
        session_service.save_message_metadata(
            session_id,
            user_id,
            {"skills": [], "skill_names": [], "research": True},
        )
        assistant_metadata: Dict[str, Any] = {
            "skills": [],
            "skill_names": [],
            "research": True,
            "research_sources": list(sources),
        }
        if token_usage:
            assistant_metadata["total_tokens"] = int(token_usage)
        session_service.save_message_metadata(session_id, assistant_id, assistant_metadata)
        if stock_code:
            session_service.record_active_stock(session_id, {"stock_code": stock_code})
        return user_id, assistant_id
    except Exception as exc:
        logger.warning(
            "Deep research metadata persistence failed for session %s: %s",
            session_id,
            exc,
        )
        return None, None


def _require_research_available():
    config = get_config()
    if not config.is_agent_available():
        raise HTTPException(status_code=400, detail="Agent mode is not enabled")
    return config


def _prepare_research_question(
    request: ResearchRequest,
) -> tuple[str, str, Optional[Dict[str, Any]]]:
    original_question = request.question.strip() or request.question
    question = request.question
    context: Optional[Dict[str, Any]] = None
    if request.stock_code:
        question = f"[Stock: {request.stock_code}] {question}"
        context = {"stock_code": request.stock_code}
    return original_question, question, context


def _register_active_research(
    request: ResearchRequest,
) -> tuple[str, threading.Event]:
    research_request_id = request.request_id or str(uuid.uuid4())
    cancel_event = threading.Event()
    with _ACTIVE_RESEARCH_LOCK:
        if request.request_id and request.request_id in _ACTIVE_RESEARCH:
            raise HTTPException(
                status_code=409,
                detail={
                    "error": "request_conflict",
                    "message": "This research request is already running",
                },
            )
        _ACTIVE_RESEARCH[research_request_id] = cancel_event
    return research_request_id, cancel_event


def _release_active_research(
    research_request_id: str,
    cancel_event: threading.Event,
) -> None:
    cancel_event.set()
    with _ACTIVE_RESEARCH_LOCK:
        if _ACTIVE_RESEARCH.get(research_request_id) is cancel_event:
            _ACTIVE_RESEARCH.pop(research_request_id, None)


def _build_research_response(
    request: ResearchRequest,
    research_request_id: str,
    result: Any,
    research_timeout: int,
    original_question: str,
) -> ResearchResponse:
    total_tokens = _coerce_non_negative_int(getattr(result, "total_tokens", 0))
    if getattr(result, "cancelled", False):
        return ResearchResponse(
            success=False,
            content="",
            sources=[],
            token_usage=total_tokens,
            error=getattr(result, "error", None) or "Deep research cancelled",
            cancelled=True,
            request_id=research_request_id,
        )
    if getattr(result, "timed_out", False):
        logger.warning("Agent research API timed out after %ss", research_timeout)
        return ResearchResponse(
            success=False,
            content="",
            sources=[],
            token_usage=0,
            error=f"Deep research timed out after {research_timeout}s",
            request_id=research_request_id,
        )

    sources = [
        f"Sub-question {i+1}: {q}"
        for i, q in enumerate(result.sub_questions)
    ]
    normalized_session_id = (request.session_id or "").strip() or None
    user_message_id: Optional[int] = None
    assistant_message_id: Optional[int] = None
    if result.success and normalized_session_id:
        user_message_id, assistant_message_id = _persist_research_turn(
            AgentChatSessionService(),
            session_id=normalized_session_id,
            question=original_question,
            report=result.report,
            sources=sources,
            token_usage=total_tokens,
            stock_code=request.stock_code,
        )

    return ResearchResponse(
        success=result.success,
        content=result.report,
        sources=sources,
        token_usage=total_tokens,
        error=result.error if not result.success else None,
        request_id=research_request_id,
        session_id=(
            normalized_session_id
            if user_message_id is not None and assistant_message_id is not None
            else None
        ),
        user_message_id=user_message_id,
        assistant_message_id=assistant_message_id,
    )


async def _execute_research_job(
    *,
    config,
    request: ResearchRequest,
    original_question: str,
    question: str,
    context: Optional[Dict[str, Any]],
    research_request_id: str,
    cancel_event: threading.Event,
    progress_callback: Optional[Any] = None,
) -> ResearchResponse:
    from src.agent.research import ResearchAgent
    from src.agent.factory import get_tool_registry
    from src.agent.llm_adapter import LLMToolAdapter

    registry = get_tool_registry()
    llm_adapter = LLMToolAdapter(config)
    budget = getattr(config, "agent_deep_research_budget", 30000)
    agent = ResearchAgent(
        tool_registry=registry,
        llm_adapter=llm_adapter,
        token_budget=budget,
    )
    research_timeout = getattr(config, "agent_deep_research_timeout", 180)
    result = await _run_research_in_background(
        agent,
        question,
        context,
        timeout=research_timeout,
        cancel_event=cancel_event,
        progress_callback=progress_callback,
    )
    return _build_research_response(
        request,
        research_request_id,
        result,
        research_timeout,
        original_question,
    )


@router.post("/research", response_model=ResearchResponse)
async def agent_research(request: ResearchRequest):
    """Run a deep-research query via the ResearchAgent.

    Similar to the ``/research`` bot command but exposed as a REST endpoint.
    When ``session_id`` is supplied, a successful report is appended to that
    chat session so it survives refresh and can be followed up on.
    """
    config = _require_research_available()
    original_question, question, context = _prepare_research_question(request)
    research_request_id, cancel_event = _register_active_research(request)
    try:
        return await _execute_research_job(
            config=config,
            request=request,
            original_question=original_question,
            question=question,
            context=context,
            research_request_id=research_request_id,
            cancel_event=cancel_event,
        )
    except HTTPException:
        raise
    except Exception:
        logger.exception("Agent research API failed")
        raise HTTPException(
            status_code=500,
            detail={"error": "internal_error", "message": "服务器内部错误"},
        )
    finally:
        _release_active_research(research_request_id, cancel_event)


@router.post("/research/stream")
async def agent_research_stream(request: ResearchRequest):
    """Run Deep Research and stream progress over SSE.

    Events are ``data:`` JSON objects:
      - progress: phase/message/progress (plus index/total/question for search)
      - done: the final ResearchResponse fields
      - error: terminal failure message
    Cancellation uses the same ``/research/{request_id}/cancel`` endpoint.
    """
    config = _require_research_available()
    original_question, question, context = _prepare_research_question(request)
    research_request_id, cancel_event = _register_active_research(request)
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue()

    def progress_callback(event: Dict[str, Any]) -> None:
        if not isinstance(event, dict):
            return
        payload: Dict[str, Any] = {
            "type": "progress",
            "phase": str(event.get("phase") or "research"),
            "message": str(event.get("message") or ""),
        }
        for key in ("progress", "index", "total", "question"):
            value = event.get(key)
            if value is not None:
                payload[key] = value
        try:
            loop.call_soon_threadsafe(queue.put_nowait, payload)
        except RuntimeError:
            pass

    async def run_research() -> None:
        try:
            result = await _execute_research_job(
                config=config,
                request=request,
                original_question=original_question,
                question=question,
                context=context,
                research_request_id=research_request_id,
                cancel_event=cancel_event,
                progress_callback=progress_callback,
            )
            queue.put_nowait({"type": "done", "response": result.model_dump()})
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.exception("Agent research stream failed")
            detail = exc.detail if isinstance(exc, HTTPException) else None
            if isinstance(detail, dict):
                message = str(
                    detail.get("message") or detail.get("error") or "服务器内部错误"
                )
            elif detail:
                message = str(detail)
            else:
                message = "服务器内部错误"
            queue.put_nowait({"type": "error", "message": message})

    async def event_generator():
        task = asyncio.create_task(run_research())
        try:
            while True:
                event = await queue.get()
                event_type = event.get("type")
                if event_type == "done":
                    response_payload = event.get("response") or {}
                    done_event = {"type": "done", **response_payload}
                    yield f"data: {json.dumps(done_event, ensure_ascii=False)}\n\n"
                    break
                if event_type == "error":
                    error_event = {
                        "type": "error",
                        "message": event.get("message") or "服务器内部错误",
                    }
                    yield f"data: {json.dumps(error_event, ensure_ascii=False)}\n\n"
                    break
                yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"
        finally:
            if not task.done():
                task.cancel()
                with suppress(asyncio.CancelledError, Exception):
                    await task
            _release_active_research(research_request_id, cancel_event)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
        background=BackgroundTask(
            _release_active_research,
            research_request_id,
            cancel_event,
        ),
    )


@router.post("/research/{request_id}/cancel", response_model=ResearchCancelResponse)
async def cancel_agent_research(request_id: str):
    """Request cooperative cancellation of an in-flight Deep Research task."""
    with _ACTIVE_RESEARCH_LOCK:
        cancel_event = _ACTIVE_RESEARCH.get(request_id)
    if cancel_event is None:
        return ResearchCancelResponse(accepted=False, request_id=request_id)
    cancel_event.set()
    return ResearchCancelResponse(accepted=True, request_id=request_id)


@router.post("/chat/stream")
async def agent_chat_stream(
    request: ChatRequest,
    session_service: AgentChatSessionService = Depends(get_agent_chat_session_service),
):
    """
    Chat with the AI Agent, streaming progress via SSE.
    Each SSE event is a JSON object with a 'type' field:
      - thinking: AI is deciding next action
      - stage_start: an agent or orchestrator stage has begun
      - stage_done: an agent or orchestrator stage finished
      - tool_start: a tool call has begun
      - tool_done: a tool call finished
      - generating: final answer being generated
      - pipeline_timeout: analysis stopped because the stage/pipeline budget expired
      - pipeline_budget_skipped: analysis stopped before an unstarted stage
        because the remaining budget was too low for useful work
      - done: analysis complete, contains 'content' and 'success'
      - error: error occurred, contains 'message'
    """
    config = get_config()
    backend_id = _select_agent_chat_backend(config)

    session_id = request.session_id or str(uuid.uuid4())
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue()
    cancel_event = threading.Event()
    request_id = request.request_id or str(uuid.uuid4())
    skill_selection = session_service.resolve_skill_selection(
        config,
        session_id,
        request.effective_skills,
    )
    skills = skill_selection.effective_skill_ids
    selected_skill_ids = skill_selection.selected_skill_ids_update
    stream_ctx = _build_agent_chat_context(request, config, skills)

    # 图片校验与视觉调用必须先于 StreamingResponse 完成：一旦开始流式，HTTPException
    # 就无法再变成 400/503 响应，只会退化成一条通用流错误（见设计说明）。也必须在下面
    # 的注册之前：注册是有副作用的，中途失败会留下一条永远不会被清理的
    # _ACTIVE_AGENT_STREAMS 记录，让同一个 request_id 之后一直被 409 挡掉。
    message_text = await asyncio.to_thread(_resolve_image_message, request)

    with _ACTIVE_AGENT_STREAMS_LOCK:
        if request_id in _ACTIVE_AGENT_STREAMS:
            raise HTTPException(
                status_code=409,
                detail={
                    "error": "request_conflict",
                    "message": "This Agent request is already running",
                },
            )
        _ACTIVE_AGENT_STREAMS[request_id] = cancel_event

    collected_events: List[dict] = []

    def progress_callback(event: dict):
        if cancel_event.is_set():
            return
        # Enrich tool events with display names
        if event.get("type") in ("tool_start", "tool_done"):
            tool = event.get("tool", "")
            event["display_name"] = TOOL_DISPLAY_NAMES.get(tool, tool)
        if isinstance(event, dict):
            collected_events.append(event)
        asyncio.run_coroutine_threadsafe(queue.put(event), loop)

    def run_sync(executor, turn):
        try:
            session_service.record_active_stock(session_id, stream_ctx)
        except Exception as exc:
            logger.warning(
                "Agent chat active stock persistence failed for session %s: %s",
                session_id,
                exc,
            )
        try:
            result = executor.execute_turn(
                turn,
                progress_callback=progress_callback,
                cancel_event=cancel_event,
            )
            persisted_metadata = _persist_turn_metadata(
                session_service,
                session_id=session_id,
                turn=turn,
                result=result,
                config=config,
                skills=skills,
                backend_id=backend_id,
                context=None,
                events=list(collected_events),
            )
            done_evidence = (persisted_metadata or {}).get("evidence")
            if done_evidence is None:
                fallback_evidence = _build_evidence(result, list(collected_events))
                if fallback_evidence["tools"] or fallback_evidence["data_gaps"]:
                    done_evidence = fallback_evidence
            event = {
                "type": "done",
                "success": result.success,
                "content": result.content,
                "error": result.error,
                "total_steps": _coerce_non_negative_int(
                    getattr(result, "total_steps", None)
                ),
                "total_tokens": _coerce_non_negative_int(
                    getattr(result, "total_tokens", None)
                ),
                "session_id": session_id,
                "user_message_id": (
                    _coerce_positive_int(getattr(result, "user_message_id", None))
                    or _coerce_positive_int(getattr(turn, "user_message_id", None))
                ),
                "assistant_message_id": _coerce_positive_int(
                    getattr(result, "assistant_message_id", None)
                ),
                "model": getattr(result, "model", "") or "",
                "provider": getattr(result, "provider", "") or "",
                "backend": getattr(result, "backend", "") or backend_id,
                "error_code": getattr(result, "error_code", None),
                "evidence": done_evidence,
                "request_id": request_id,
            }
            asyncio.run_coroutine_threadsafe(queue.put(event), loop)
            _schedule_context_prewarm(executor, config, session_id, bool(result.success))
        except Exception as exc:
            logger.error("Agent stream error: %s", exc)
            event = {
                "type": "error",
                "message": "Agent Chat failed" if backend_id == "codex_app_server" else str(exc),
                "error_code": getattr(exc, "code", "unknown_backend_error"),
                "backend": backend_id,
                "request_id": request_id,
            }
            asyncio.run_coroutine_threadsafe(queue.put(event), loop)

    async def event_generator():
        fut = None
        try:
            try:
                executor = await asyncio.to_thread(_build_executor, config, skills or None)
                stream_wait_timeout = _resolve_stream_wait_timeout(executor)
                if request.replace_user_message_id:
                    try:
                        await asyncio.to_thread(
                            session_service.delete_messages_from_user_for_replacement,
                            session_id,
                            request.replace_user_message_id,
                        )
                    except Exception as exc:
                        logger.warning(
                            "Agent chat edit replacement failed for session %s: %s",
                            session_id,
                            exc,
                        )
                elif request.replace_assistant_message_id:
                    try:
                        await asyncio.to_thread(
                            session_service.delete_turn_for_replacement,
                            session_id,
                            request.replace_assistant_message_id,
                        )
                    except Exception as exc:
                        logger.warning(
                            "Agent chat turn replacement failed for session %s: %s",
                            session_id,
                            exc,
                        )
                turn = await asyncio.to_thread(
                    executor.prepare_turn,
                    message=message_text,
                    session_id=session_id,
                    context=stream_ctx,
                    selected_skill_ids=selected_skill_ids,
                )
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.error("Agent request preparation failed: %s", exc, exc_info=True)
                event = {
                    "type": "error",
                    "message": "Agent request was not accepted",
                    "error_code": "request_not_accepted",
                    "backend": backend_id,
                    "request_id": request_id,
                }
                yield "data: " + json.dumps(event, ensure_ascii=False) + "\n\n"
                return

            accepted_event = {
                "type": "accepted",
                "backend": backend_id,
                "request_id": request_id,
                "session_id": session_id,
                "user_message_id": _coerce_positive_int(
                    getattr(turn, "user_message_id", None)
                ),
            }
            yield "data: " + json.dumps(accepted_event, ensure_ascii=False) + "\n\n"

            # Backend execution starts only after the accepted event has been
            # yielded, so Web state and server persistence share one commit point.
            fut = loop.run_in_executor(None, run_sync, executor, turn)
            while True:
                try:
                    if backend_id == "codex_app_server":
                        # Codex owns one authoritative backend deadline.  A
                        # second API timeout would race it and could emit a
                        # terminal event before process cleanup finishes.
                        event = await queue.get()
                    else:
                        event = await asyncio.wait_for(queue.get(), timeout=stream_wait_timeout)
                except asyncio.TimeoutError:
                    # The runtime's own budget did not produce a terminal event in
                    # time.  This deadline path does not stop the worker (only an
                    # explicit cancel does), so the pipeline may still finish and
                    # persist its own message afterwards; record it, since the
                    # user's stream has already ended by then.
                    logger.warning(
                        "agent stream wait limit expired after %ss for session %s; "
                        "the %s worker is still running and may persist its result",
                        stream_wait_timeout,
                        session_id,
                        backend_id,
                    )
                    event = {"type": "error", "message": "分析超时", "error_code": "timeout"}
                    yield "data: " + json.dumps(event, ensure_ascii=False) + "\n\n"
                    break
                yield "data: " + json.dumps(event, ensure_ascii=False) + "\n\n"
                if event.get("type") in ("done", "error"):
                    break
        finally:
            if fut is None or not fut.done():
                # 客户端断连（或主动取消）时两个后端都靠这个 event 收工：
                # 否则 worker 会继续跑完并把一条用户看不到的回复写进会话，
                # 刷新后才冒出来——这正是 codex 分支注释里记的那个坑。
                cancel_event.set()
            try:
                if backend_id == "codex_app_server" and fut is not None:
                    while not fut.done():
                        try:
                            await asyncio.shield(fut)
                        except asyncio.CancelledError:
                            # Client disconnect cancellation must not abandon the
                            # owned Codex/tool worker before it actually exits.
                            cancel_event.set()
                    if not fut.cancelled():
                        fut.result()
                elif fut is not None:
                    await asyncio.wait_for(fut, timeout=5.0)
            except asyncio.CancelledError:
                pass
            except asyncio.TimeoutError:
                # Cleanup taking longer than 5s is treated as an expected timeout; no warning.
                logger.debug("agent executor cleanup timed out after 5s for session %s", session_id)
            except Exception as exc:
                logger.warning("agent executor cleanup error (ignored): %s", exc, exc_info=True)
            finally:
                with _ACTIVE_AGENT_STREAMS_LOCK:
                    if _ACTIVE_AGENT_STREAMS.get(request_id) is cancel_event:
                        _ACTIVE_AGENT_STREAMS.pop(request_id, None)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
            "Connection": "keep-alive",
        },
    )


@router.post("/chat/stream/{request_id}/cancel")
async def cancel_agent_chat_stream(request_id: str):
    """Signal cancellation while the original SSE remains open.

    Applies to both backends: the Codex turn interrupt and the LiteLLM run
    loop's cancel event are signalled through the same registry entry.
    """
    with _ACTIVE_AGENT_STREAMS_LOCK:
        cancel_event = _ACTIVE_AGENT_STREAMS.get(request_id)
    if cancel_event is None:
        raise HTTPException(
            status_code=404,
            detail={
                "error": "request_not_active",
                "message": "This Agent request is no longer running",
            },
        )
    cancel_event.set()
    return {"accepted": True, "request_id": request_id}
