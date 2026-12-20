# -*- coding: utf-8 -*-
"""Tests for per-intent tool pruning across the single Agent Chat path."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import patch

from src.agent.agent_backend import AgentRunRequest, LiteLLMAgentBackend
from src.agent.chat_executor import AgentChatExecutor
from src.agent.executor import (
    AgentExecutor,
    PreparedAgentChat,
    prepare_agent_chat,
)
from src.agent.llm_adapter import LLMResponse
from src.agent.tools.registry import ToolDefinition, ToolRegistry


def _registry_with_names(*names: str) -> ToolRegistry:
    registry = ToolRegistry()
    for name in names:
        registry.register(
            ToolDefinition(
                name=name,
                description=f"test tool {name}",
                parameters=[],
                handler=lambda name=name: {"tool": name},
            )
        )
    return registry


class _CaptureAdapter:
    def __init__(self) -> None:
        self._config = SimpleNamespace(agent_chat_site_operations_enabled=True)
        self.tools: list[str] | None = None

    def call_with_tools(self, messages, tools, timeout=None, progress_callback=None, cancel_event=None):
        self.tools = [tool["function"]["name"] for tool in tools]
        return LLMResponse(content="answer", provider="openai", model="model")


def _prepare(message: str, *, context=None, use_codex_prompt: bool = False) -> PreparedAgentChat:
    config = SimpleNamespace(agent_chat_site_operations_enabled=True)
    with patch(
        "src.agent.executor.build_agent_chat_context_bundle",
        return_value=SimpleNamespace(context_messages=[], diagnostics={}),
    ), patch(
        "src.agent.executor.build_visible_chat_history",
        return_value=[],
    ):
        return prepare_agent_chat(
            message=message,
            session_id="session-1",
            context=context,
            config=config,
            context_llm_adapter=object(),
            skill_instructions="",
            default_skill_policy="",
            use_legacy_default_prompt=False,
            use_codex_prompt=use_codex_prompt,
            include_provider_trace=True,
        )


def test_tool_registry_filtered_preserves_order_and_ignores_unknown() -> None:
    registry = _registry_with_names("alpha", "beta", "gamma")

    filtered = registry.filtered(("gamma", "unknown", "alpha"))

    assert filtered.list_names() == ["alpha", "gamma"]
    assert registry.list_names() == ["alpha", "beta", "gamma"]
    assert len(registry.filtered(())) == 0


def test_prepare_quote_mode_prunes_tools_and_prompt() -> None:
    prepared = _prepare("600519 现在多少钱")

    assert prepared.intent_mode == "quote"
    assert prepared.allowed_tool_names == ("get_realtime_quote", "get_stock_info")
    assert "回答模式：quote" in prepared.system_prompt
    assert "不要执行四阶段" in prepared.system_prompt


def test_prepare_technical_mode_prunes_news_and_site_tools() -> None:
    prepared = _prepare("帮我看下 AAPL 的支撑位", context={"stock_code": "AAPL"})

    assert prepared.intent_mode == "technical"
    assert prepared.allowed_tool_names is not None
    assert "get_realtime_quote" in prepared.allowed_tool_names
    assert "analyze_trend" in prepared.allowed_tool_names
    assert "search_stock_news" not in prepared.allowed_tool_names
    assert "get_history_view" not in prepared.allowed_tool_names
    assert "回答模式：technical" in prepared.system_prompt


def test_prepare_compare_mode_requires_every_stock_and_keeps_technical_tools() -> None:
    prepared = _prepare("比较 600519 和 000858")

    assert prepared.intent_mode == "compare"
    assert prepared.allowed_tool_names is not None
    assert "analyze_trend" in prepared.allowed_tool_names
    assert "search_stock_news" in prepared.allowed_tool_names
    assert "search_comprehensive_intel" in prepared.allowed_tool_names
    assert "get_stock_backtest_summary" in prepared.allowed_tool_names
    assert "get_history_view" not in prepared.allowed_tool_names
    assert "回答模式：compare" in prepared.system_prompt
    assert "每一只" in prepared.system_prompt
    assert "不要只分析第一只" in prepared.system_prompt
    assert any("600519" in msg["content"] and "000858" in msg["content"] for msg in prepared.history_messages)


def test_prepare_compare_mode_resolves_chinese_name_references() -> None:
    prepared = _prepare("比较贵州茅台和五粮液")

    assert prepared.intent_mode == "compare"
    assert prepared.allowed_tool_names is not None
    reference_message = next(
        msg["content"]
        for msg in prepared.history_messages
        if "系统已识别的股票引用" in msg["content"]
    )
    assert "600519" in reference_message
    assert "000858" in reference_message
    assert "贵州茅台" in reference_message
    assert "五粮液" in reference_message


def test_prepare_site_mode_keeps_site_views_and_core_stock_reads() -> None:
    prepared = _prepare("我的持仓里的中芯国际怎么样")

    assert prepared.intent_mode == "site"
    assert prepared.allowed_tool_names is not None
    for required in (
        "get_portfolio_snapshot",
        "get_history_view",
        "get_market_indices",
        "manage_watchlist",
        "start_stock_analysis",
        "get_realtime_quote",
        "get_daily_history",
        "analyze_trend",
    ):
        assert required in prepared.allowed_tool_names
    assert "search_stock_news" not in prepared.allowed_tool_names
    assert "回答模式：site" in prepared.system_prompt


def test_prepare_general_smalltalk_exposes_no_tools_and_unknown_keeps_fallback() -> None:
    smalltalk = _prepare("你好")
    assert smalltalk.intent_mode == "general"
    assert smalltalk.allowed_tool_names == ()
    assert "回答模式" not in smalltalk.system_prompt

    unknown = _prepare("讲个笑话")
    assert unknown.intent_mode == "general"
    assert unknown.allowed_tool_names is None


def test_prepare_codex_prompt_skips_intent_mode_section_and_tool_pruning() -> None:
    prepared = _prepare("600519 现在多少钱", use_codex_prompt=True)

    assert prepared.allowed_tool_names is None
    assert "回答模式：quote" not in prepared.system_prompt


def test_litellm_backend_filters_registry_by_allowed_tool_names() -> None:
    registry = _registry_with_names(
        "get_realtime_quote",
        "search_stock_news",
        "get_history_view",
    )
    adapter = _CaptureAdapter()
    backend = LiteLLMAgentBackend(registry, adapter)

    result = backend.run(
        AgentRunRequest(
            system_prompt="system",
            history_messages=[],
            user_message="600519 现在多少钱",
            session_id="session-1",
            stock_scope=None,
            max_steps=2,
            max_wall_clock_seconds=30,
            allowed_tool_names=("get_realtime_quote",),
        )
    )

    assert result.success is True
    assert adapter.tools == ["get_realtime_quote"]


def test_litellm_backend_empty_allowed_names_exposes_zero_tools() -> None:
    registry = _registry_with_names("get_realtime_quote", "get_history_view")
    adapter = _CaptureAdapter()
    backend = LiteLLMAgentBackend(registry, adapter)

    result = backend.run(
        AgentRunRequest(
            system_prompt="system",
            history_messages=[],
            user_message="你好",
            session_id="session-1",
            stock_scope=None,
            max_steps=2,
            max_wall_clock_seconds=30,
            allowed_tool_names=(),
        )
    )

    assert result.success is True
    assert adapter.tools == []


def test_agent_chat_executor_forwards_allowed_tool_names() -> None:
    class _Backend:
        backend_id = "litellm"
        runtime_owns_loop = False

        def __init__(self) -> None:
            self.request = None

        def run(self, request):
            self.request = request
            from src.agent.agent_backend import AgentRunResult

            return AgentRunResult(success=True, final_answer="answer", backend="litellm")

    backend = _Backend()
    prepared = PreparedAgentChat(
        system_prompt="system",
        history_messages=[],
        stock_scope=None,
        intent_mode="quote",
        allowed_tool_names=("get_realtime_quote",),
    )
    executor = AgentChatExecutor(
        backend=backend,
        config=SimpleNamespace(),
        context_llm_adapter=object(),
    )
    with patch("src.agent.chat_executor.prepare_agent_chat", return_value=prepared), \
         patch("src.agent.chat_executor.conversation_manager.get_or_create"), \
         patch("src.agent.chat_executor.conversation_manager.add_user_message", return_value=1), \
         patch("src.agent.chat_executor.conversation_manager.add_message", return_value=2), \
         patch("src.agent.chat_executor.persist_provider_trace_turns"):
        executor.chat("600519 现在多少钱", "session-1")

    assert backend.request.allowed_tool_names == ("get_realtime_quote",)
    assert backend.request.cancel_event is None


def test_agent_executor_chat_uses_filtered_registry_and_prompt() -> None:
    registry = _registry_with_names(
        "get_realtime_quote",
        "get_stock_info",
        "search_stock_news",
        "get_history_view",
    )
    adapter = _CaptureAdapter()
    executor = AgentExecutor(registry, adapter, max_steps=2)

    with patch("src.agent.conversation.conversation_manager.get_or_create"), \
         patch("src.agent.conversation.conversation_manager.add_message", return_value=1), \
         patch(
             "src.agent.executor.build_agent_chat_context_bundle",
             return_value=SimpleNamespace(context_messages=[], diagnostics={}),
         ), \
         patch("src.agent.executor.persist_provider_trace_turns"):
        result = executor.chat("600519 现在多少钱", "session-1")

    assert result.success is True
    assert adapter.tools == ["get_realtime_quote", "get_stock_info"]
    assert "回答模式：quote" in result.messages[0]["content"]


def test_agent_executor_chat_smalltalk_uses_zero_tools() -> None:
    registry = _registry_with_names("get_realtime_quote", "get_history_view")
    adapter = _CaptureAdapter()
    executor = AgentExecutor(registry, adapter, max_steps=2)

    with patch("src.agent.conversation.conversation_manager.get_or_create"), \
         patch("src.agent.conversation.conversation_manager.add_message", return_value=1), \
         patch(
             "src.agent.executor.build_agent_chat_context_bundle",
             return_value=SimpleNamespace(context_messages=[], diagnostics={}),
         ), \
         patch("src.agent.executor.persist_provider_trace_turns"):
        result = executor.chat("你好", "session-1")

    assert result.success is True
    assert adapter.tools == []


def test_prepare_site_mode_prunes_to_portfolio_subset() -> None:
    prepared = _prepare("我的持仓情况怎么样")

    assert prepared.intent_mode == "site"
    names = prepared.allowed_tool_names
    assert names is not None
    assert "get_portfolio_snapshot" in names
    assert "propose_portfolio_trade" in names
    assert "manage_watchlist" not in names
    assert "get_scheduled_tasks_view" not in names
    assert len(names) < 66


def test_prepare_site_mode_market_query_does_not_expose_portfolio_writes() -> None:
    prepared = _prepare("今天大盘怎么样")

    assert prepared.intent_mode == "site"
    names = prepared.allowed_tool_names
    assert names is not None
    assert "get_market_indices" in names
    assert "get_sector_rankings" in names
    assert "propose_portfolio_trade" not in names
    assert "manage_watchlist" not in names
    assert "get_portfolio_snapshot" not in names


def test_prepare_site_mode_schedule_query_keeps_schedule_actions() -> None:
    prepared = _prepare("每天 9 点定时执行大盘复盘")

    assert prepared.intent_mode == "site"
    names = prepared.allowed_tool_names
    assert names is not None
    assert "get_scheduled_tasks_view" in names
    assert "create_scheduled_task" in names
    assert "manage_watchlist" not in names


def test_prepare_site_mode_mixed_stock_query_expands_core_reads() -> None:
    prepared = _prepare("我的持仓里的中芯国际怎么样")

    assert prepared.intent_mode == "site"
    names = prepared.allowed_tool_names
    assert names is not None
    assert "get_portfolio_snapshot" in names
    assert "get_realtime_quote" in names
    assert "get_market_indices" in names
    assert "manage_watchlist" in names
    assert "search_stock_news" not in names


def test_prepare_site_mode_unknown_action_keeps_full_site_surface() -> None:
    from src.agent.chat_intent_router import _SITE_TOOL_NAMES, _site_tool_names_for_message

    assert _site_tool_names_for_message("帮我创建一个新策略") == _SITE_TOOL_NAMES
