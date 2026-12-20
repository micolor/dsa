# -*- coding: utf-8 -*-
"""Agent Chat API transaction and compatibility regressions."""

import asyncio
import json
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from api.app import create_app
from api.v1.endpoints import agent as agent_endpoint
from src.config import Config
from src.services.agent_chat_session_service import AgentChatSessionService
from src.storage import DatabaseManager


def setup_function() -> None:
    DatabaseManager.reset_instance()
    Config.reset_instance()


def teardown_function() -> None:
    DatabaseManager.reset_instance()
    Config.reset_instance()


def _litellm_config(**overrides):
    values = {
        "agent_backend": "auto",
        "is_agent_available": lambda: True,
        "report_language": "zh",
    }
    values.update(overrides)
    return SimpleNamespace(**values)


def _codex_config(**overrides):
    values = {
        "agent_backend": "codex_app_server",
        "agent_arch": "single",
        "agent_orchestrator_timeout_s": 600,
        "report_language": "zh",
    }
    values.update(overrides)
    return SimpleNamespace(**values)


def _result(*, backend: str = "litellm", success: bool = True, error_code=None):
    return SimpleNamespace(
        success=success,
        content="ok" if success else "",
        error=None if success else error_code,
        total_steps=1,
        backend=backend,
        error_code=error_code,
    )


def _executor(result=None) -> MagicMock:
    executor = MagicMock()
    executor.prepare_turn.return_value = object()
    executor.execute_turn.return_value = result or _result()
    return executor


def _sse_events(text: str) -> list[dict]:
    return [
        json.loads(line.removeprefix("data: "))
        for line in text.splitlines()
        if line.startswith("data: ")
    ]


async def _collect_stream_events(request: "agent_endpoint.ChatRequest") -> list[dict]:
    response = await agent_endpoint.agent_chat_stream(
        request,
        session_service=AgentChatSessionService(),
    )
    return [
        json.loads(chunk.removeprefix("data: ").strip())
        async for chunk in response.body_iterator
    ]


async def _immediate_to_thread(func, /, *args, **kwargs):
    return func(*args, **kwargs)


def test_chat_session_messages_api_does_not_expose_provider_trace(tmp_path: Path) -> None:
    db = DatabaseManager(db_url=f"sqlite:///{tmp_path / 'trace.db'}")
    session_id = "api-trace-hidden"
    user_id = db.save_conversation_user_turn(
        session_id,
        "visible question",
        ["technical"],
    )
    assistant_id = db.save_conversation_message(session_id, "assistant", "visible answer")
    db.save_agent_provider_turn(
        session_id=session_id,
        run_id="run-hidden",
        provider="deepseek",
        model="deepseek/deepseek-chat",
        anchor_user_message_id=user_id,
        anchor_assistant_message_id=assistant_id,
        messages=[
            {
                "role": "assistant",
                "content": "checking",
                "reasoning_content": "SECRET_REASONING",
                "tool_calls": [{"id": "call_1", "name": "echo", "arguments": {}}],
            },
            {"role": "tool", "tool_call_id": "call_1", "content": "SECRET_TOOL_RESULT"},
        ],
        contains_reasoning=True,
        contains_tool_calls=True,
        contains_thinking_blocks=False,
        must_roundtrip=True,
        estimated_tokens=10,
    )

    with patch("api.middlewares.auth.is_auth_enabled", return_value=False):
        response = TestClient(create_app(static_dir=tmp_path / "static")).get(
            f"/api/v1/agent/chat/sessions/{session_id}"
        )

    assert response.status_code == 200
    assert [(msg["role"], msg["content"]) for msg in response.json()["messages"]] == [
        ("user", "visible question"),
        ("assistant", "visible answer"),
    ]
    assert response.json()["session_state"] == {
        "selected_skill_ids": ["technical"],
        "active_stock": None,
    }
    assert "SECRET_REASONING" not in response.text
    assert "SECRET_TOOL_RESULT" not in response.text


def test_agent_chat_forwards_stock_context_to_executor(tmp_path: Path) -> None:
    executor = MagicMock()
    executor.chat.return_value = _result()

    with patch("api.middlewares.auth.is_auth_enabled", return_value=False), \
         patch("api.v1.endpoints.agent.get_config", return_value=_litellm_config(report_language="en")), \
         patch("api.v1.endpoints.agent._build_executor", return_value=executor):
        response = TestClient(create_app(static_dir=tmp_path / "static")).post(
            "/api/v1/agent/chat",
            json={
                "message": "如果不考虑 TTM 呢",
                "session_id": "s1",
                "context": {"stock_code": "600519", "stock_name": "匿名标的"},
            },
        )

    assert response.status_code == 200
    kwargs = executor.chat.call_args.kwargs
    assert kwargs["context"] == {
        "stock_code": "600519",
        "stock_name": "匿名标的",
        "report_language": "en",
    }


def test_agent_chat_preserves_explicit_report_language(tmp_path: Path) -> None:
    executor = MagicMock()
    executor.chat.return_value = _result()

    with patch("api.middlewares.auth.is_auth_enabled", return_value=False), \
         patch("api.v1.endpoints.agent.get_config", return_value=_litellm_config(report_language="en")), \
         patch("api.v1.endpoints.agent._build_executor", return_value=executor):
        response = TestClient(create_app(static_dir=tmp_path / "static")).post(
            "/api/v1/agent/chat",
            json={
                "message": "분석해 주세요",
                "session_id": "explicit-language",
                "context": {"report_language": "ko"},
            },
        )

    assert response.status_code == 200
    assert executor.chat.call_args.kwargs["context"]["report_language"] == "ko"


@pytest.mark.parametrize("provided_language", [None, "", "   "])
def test_agent_chat_treats_null_or_blank_report_language_as_missing(
    tmp_path: Path, provided_language
) -> None:
    executor = MagicMock()
    executor.chat.return_value = _result()

    with patch("api.middlewares.auth.is_auth_enabled", return_value=False), \
         patch("api.v1.endpoints.agent.get_config", return_value=_litellm_config(report_language="en")), \
         patch("api.v1.endpoints.agent._build_executor", return_value=executor):
        response = TestClient(create_app(static_dir=tmp_path / "static")).post(
            "/api/v1/agent/chat",
            json={
                "message": "analyze",
                "session_id": "default-language",
                "context": {"report_language": provided_language},
            },
        )

    assert response.status_code == 200
    assert executor.chat.call_args.kwargs["context"]["report_language"] == "en"


@pytest.mark.parametrize("provided_language", [None, "", "   "])
def test_agent_chat_stream_treats_null_or_blank_report_language_as_missing(
    tmp_path: Path, provided_language
) -> None:
    executor = _executor(_result(backend="litellm"))

    with patch("api.middlewares.auth.is_auth_enabled", return_value=False), \
         patch("api.v1.endpoints.agent.asyncio.to_thread", side_effect=_immediate_to_thread), \
         patch("api.v1.endpoints.agent.get_config", return_value=_litellm_config(report_language="en")), \
         patch("api.v1.endpoints.agent._build_executor", return_value=executor):
        events = asyncio.run(
            _collect_stream_events(
                agent_endpoint.ChatRequest(
                    message="analyze",
                    session_id="stream-default-language",
                    context={"report_language": provided_language},
                )
            )
        )

    assert [event["type"] for event in events] == ["accepted", "done"]
    assert executor.prepare_turn.call_args.kwargs["context"]["report_language"] == "en"


@pytest.mark.parametrize("provided_language, expected_language", [
    (None, "en"),
    ("", "en"),
    ("   ", "en"),
    ("ko", "ko"),
])
def test_build_agent_chat_context_normalizes_default_report_language(
    provided_language, expected_language
) -> None:
    request = agent_endpoint.ChatRequest(
        message="question",
        context={"report_language": provided_language} if provided_language is not None else {"report_language": None},
    )

    context = agent_endpoint._build_agent_chat_context(
        request,
        _litellm_config(report_language="en"),
        skills=None,
    )

    assert context["report_language"] == expected_language


def test_requested_skill_normalization_reuses_agent_factory_catalog_rules() -> None:
    from src.agent.factory import normalize_requested_skill_ids

    skill_manager = MagicMock()
    skill_manager.list_skills.return_value = [
        SimpleNamespace(name="technical"),
        SimpleNamespace(name="risk"),
    ]

    with patch("src.agent.factory.get_skill_manager", return_value=skill_manager):
        normalized = normalize_requested_skill_ids(
            _litellm_config(),
            [" technical ", "technical", "unknown", "risk"],
        )

    assert normalized == ["technical", "risk"]


def test_agent_chat_inherits_saved_skills_without_rewriting_session_state(tmp_path: Path) -> None:
    db = DatabaseManager(db_url=f"sqlite:///{tmp_path / 'inherit.db'}")
    db.save_conversation_user_turn("saved-session", "first", ["technical"])
    config = _litellm_config()
    executor = MagicMock()
    executor.chat.return_value = _result()

    with patch("api.middlewares.auth.is_auth_enabled", return_value=False), \
         patch("api.v1.endpoints.agent.get_config", return_value=config), \
         patch("api.v1.endpoints.agent._build_executor", return_value=executor) as build_executor:
        response = TestClient(create_app(static_dir=tmp_path / "static")).post(
            "/api/v1/agent/chat",
            json={
                "message": "follow up",
                "session_id": "saved-session",
                "context": {
                    "stock_code": "600519",
                    "skills": ["old_skill"],
                    "strategies": ["older_strategy"],
                },
            },
        )

    assert response.status_code == 200
    build_executor.assert_called_once_with(config, ["technical"])
    context = executor.chat.call_args.kwargs["context"]
    assert context["stock_code"] == "600519"
    assert context["skills"] == ["technical"]
    assert "strategies" not in context
    assert executor.chat.call_args.kwargs["selected_skill_ids"] is None


def test_agent_chat_all_invalid_skills_inherit_without_clearing_state(tmp_path: Path) -> None:
    db = DatabaseManager(db_url=f"sqlite:///{tmp_path / 'all-invalid.db'}")
    db.save_conversation_user_turn("saved-session", "first", ["technical"])
    config = _litellm_config()
    executor = MagicMock()
    executor.chat.return_value = _result()
    skill_manager = MagicMock()
    skill_manager.list_skills.return_value = [SimpleNamespace(name="technical")]

    with patch("api.middlewares.auth.is_auth_enabled", return_value=False), \
         patch("api.v1.endpoints.agent.get_config", return_value=config), \
         patch("src.agent.factory.get_skill_manager", return_value=skill_manager), \
         patch("api.v1.endpoints.agent._build_executor", return_value=executor) as build_executor:
        response = TestClient(create_app(static_dir=tmp_path / "static")).post(
            "/api/v1/agent/chat",
            json={
                "message": "follow up",
                "session_id": "saved-session",
                "skills": ["old_technical"],
            },
        )

    assert response.status_code == 200
    build_executor.assert_called_once_with(config, ["technical"])
    assert executor.chat.call_args.kwargs["context"]["skills"] == ["technical"]
    assert executor.chat.call_args.kwargs["selected_skill_ids"] is None
    assert db.get_conversation_session_selected_skill_ids("saved-session") == [
        "technical"
    ]


def test_chat_session_messages_returns_null_when_state_is_missing(tmp_path: Path) -> None:
    db = DatabaseManager(db_url=f"sqlite:///{tmp_path / 'default-state.db'}")
    db.save_conversation_message("legacy-session", "user", "legacy question")

    with patch("api.middlewares.auth.is_auth_enabled", return_value=False), \
         patch("api.v1.endpoints.agent.get_config", return_value=_litellm_config()):
        response = TestClient(create_app(static_dir=tmp_path / "static")).get(
            "/api/v1/agent/chat/sessions/legacy-session"
        )

    assert response.status_code == 200
    assert response.json()["session_state"] == {
        "selected_skill_ids": None,
        "active_stock": None,
    }


def test_codex_agent_chat_rejects_non_streaming_entrypoint(tmp_path: Path) -> None:
    with patch("api.middlewares.auth.is_auth_enabled", return_value=False), \
         patch("api.v1.endpoints.agent.get_config", return_value=_codex_config()), \
         patch("api.v1.endpoints.agent._build_executor") as build_executor:
        response = TestClient(create_app(static_dir=tmp_path / "static")).post(
            "/api/v1/agent/chat",
            json={"message": "分析 600519"},
        )

    assert response.status_code == 400
    assert response.json()["error"] == "capability_unsupported"
    build_executor.assert_not_called()


def test_agent_status_exposes_only_compatibility_fields() -> None:
    payload = {
        "backend": "codex_app_server",
        "available": True,
        "experimental": True,
        "version": "codex-cli test",
        "error_code": None,
        "message": None,
        "stderr_preview": "must-not-leak",
    }
    with patch("api.v1.endpoints.agent.get_config", return_value=SimpleNamespace()), \
         patch("api.v1.endpoints.agent._get_agent_chat_status", return_value=payload):
        response = asyncio.run(agent_endpoint.get_agent_status())

    assert response.model_dump() == {
        "backend": "codex_app_server",
        "available": True,
        "experimental": True,
        "version": "codex-cli test",
        "error_code": None,
        "message": None,
    }


def test_agent_models_is_compatible_empty_list_for_codex() -> None:
    with patch("api.v1.endpoints.agent.get_config", return_value=_codex_config()):
        response = asyncio.run(agent_endpoint.get_agent_models())
    assert response.models == []


def test_agent_models_do_not_fall_back_to_litellm_for_codex_or_invalid_backend() -> None:
    deployment = {
        "deployment_id": "default-model",
        "model": "openai/model",
        "provider": "openai",
        "source": "env",
    }
    for config in (
        SimpleNamespace(agent_backend="invalid", agent_arch="single"),
        SimpleNamespace(agent_backend="codex_app_server", agent_arch="multi"),
    ):
        with patch("api.v1.endpoints.agent.get_config", return_value=config), \
             patch("api.v1.endpoints.agent.list_agent_model_deployments", return_value=[deployment]) as deployments:
            response = asyncio.run(agent_endpoint.get_agent_models())
        assert response.models == []
        deployments.assert_not_called()


def test_agent_models_does_not_hide_unexpected_backend_resolution_errors() -> None:
    with patch("api.v1.endpoints.agent.get_config", return_value=_litellm_config()), \
         patch(
             "src.agent.agent_backend.resolve_agent_backend_id",
             side_effect=ValueError("programming error"),
         ), \
         pytest.raises(ValueError, match="programming error"):
        asyncio.run(agent_endpoint.get_agent_models())


def test_stream_prepares_and_persists_before_accepted_then_starts_backend() -> None:
    executor = _executor(_result(backend="codex_app_server"))

    async def exercise() -> dict:
        with patch("api.v1.endpoints.agent.asyncio.to_thread", side_effect=_immediate_to_thread), \
             patch("api.v1.endpoints.agent.get_config", return_value=_codex_config()), \
             patch("api.v1.endpoints.agent._get_agent_chat_status", side_effect=AssertionError("status probe repeated")), \
             patch("api.v1.endpoints.agent._build_executor", return_value=executor):
            response = await agent_endpoint.agent_chat_stream(
                agent_endpoint.ChatRequest(
                    message="分析 AAPL",
                    session_id="accepted-session",
                    request_id="accepted-request",
                    context={"stock_code": "AAPL"},
                ),
                session_service=AgentChatSessionService(),
            )
            iterator = response.body_iterator
            first = json.loads((await anext(iterator)).removeprefix("data: ").strip())
            executor.prepare_turn.assert_called_once_with(
                message="分析 AAPL",
                session_id="accepted-session",
                context={"stock_code": "AAPL", "report_language": "zh"},
                selected_skill_ids=None,
            )
            executor.execute_turn.assert_not_called()
            await iterator.aclose()
            return first

    first_event = asyncio.run(exercise())
    assert first_event == {
        "type": "accepted",
        "backend": "codex_app_server",
        "request_id": "accepted-request",
        "session_id": "accepted-session",
        "user_message_id": None,
    }
    executor.execute_turn.assert_not_called()


def test_stream_routed_turn_accepted_carries_inner_user_message_id() -> None:
    from src.agent.routed_chat_executor import RoutedChatTurn

    executor = _executor(_result(backend="litellm"))
    executor.prepare_turn.return_value = RoutedChatTurn(
        delegate=object(),
        inner=SimpleNamespace(user_message_id=77),
    )

    with patch("api.v1.endpoints.agent.asyncio.to_thread", side_effect=_immediate_to_thread), \
         patch("api.v1.endpoints.agent.get_config", return_value=_litellm_config()), \
         patch("api.v1.endpoints.agent._build_executor", return_value=executor):
        events = asyncio.run(
            _collect_stream_events(
                agent_endpoint.ChatRequest(
                    message="分析 600519",
                    session_id="routed-session",
                    request_id="routed-request",
                )
            )
        )

    assert [event["type"] for event in events] == ["accepted", "done"]
    assert events[0]["user_message_id"] == 77
    assert events[1]["user_message_id"] == 77


def test_schedule_context_prewarm_falls_back_to_llm_adapter_attribute() -> None:
    adapter = object()
    config = SimpleNamespace(agent_context_compression_enabled=True)
    executor = SimpleNamespace(llm_adapter=adapter)

    with patch(
        "src.agent.chat_context.schedule_agent_chat_context_prewarm"
    ) as schedule:
        agent_endpoint._schedule_context_prewarm(
            executor, config, "prewarm-session", True
        )
        agent_endpoint._schedule_context_prewarm(
            executor, config, "failed-session", False
        )

    schedule.assert_called_once_with("prewarm-session", adapter, config)


def test_stream_forwards_normalized_skill_selection_to_prepare_turn() -> None:
    executor = _executor(_result(backend="litellm"))
    config = _litellm_config()

    with patch("api.v1.endpoints.agent.asyncio.to_thread", side_effect=_immediate_to_thread), \
         patch("api.v1.endpoints.agent.get_config", return_value=config), \
         patch(
             "src.services.agent_chat_session_service.normalize_requested_skill_ids",
             return_value=["risk"],
         ), \
         patch("api.v1.endpoints.agent._build_executor", return_value=executor) as build_executor:
        events = asyncio.run(
            _collect_stream_events(
                agent_endpoint.ChatRequest(
                    message="check risk",
                    session_id="risk-session",
                    skills=[" risk ", "risk"],
                )
            )
        )

    assert [event["type"] for event in events] == ["accepted", "done"]
    build_executor.assert_called_once_with(config, ["risk"])
    executor.prepare_turn.assert_called_once_with(
        message="check risk",
        session_id="risk-session",
        context={"skills": ["risk"], "report_language": "zh"},
        selected_skill_ids=["risk"],
    )


def test_stream_all_invalid_skills_inherit_without_clearing_state() -> None:
    db = DatabaseManager(db_url="sqlite:///:memory:")
    db.save_conversation_user_turn("saved-session", "first", ["technical"])
    session_service = AgentChatSessionService(db)
    executor = _executor(_result(backend="litellm"))
    config = _litellm_config()
    skill_manager = MagicMock()
    skill_manager.list_skills.return_value = [SimpleNamespace(name="technical")]

    async def exercise() -> list[dict]:
        with patch("api.v1.endpoints.agent.asyncio.to_thread", side_effect=_immediate_to_thread), \
             patch("api.v1.endpoints.agent.get_config", return_value=config), \
             patch("src.agent.factory.get_skill_manager", return_value=skill_manager), \
             patch("api.v1.endpoints.agent._build_executor", return_value=executor) as build_executor:
            response = await agent_endpoint.agent_chat_stream(
                agent_endpoint.ChatRequest(
                    message="follow up",
                    session_id="saved-session",
                    skills=["old_technical"],
                ),
                session_service=session_service,
            )
            events = [
                json.loads(chunk.removeprefix("data: ").strip())
                async for chunk in response.body_iterator
            ]

        build_executor.assert_called_once_with(config, ["technical"])
        return events

    events = asyncio.run(exercise())

    assert [event["type"] for event in events] == ["accepted", "done"]
    executor.prepare_turn.assert_called_once_with(
        message="follow up",
        session_id="saved-session",
        context={"skills": ["technical"], "report_language": "zh"},
        selected_skill_ids=None,
    )
    assert db.get_conversation_session_selected_skill_ids("saved-session") == [
        "technical"
    ]


def test_codex_stream_skill_resolution_failure_does_not_register_request() -> None:
    request_id = "skill-resolution-failure"
    session_service = MagicMock(spec=AgentChatSessionService)
    session_service.resolve_skill_selection.side_effect = RuntimeError("database read failed")

    try:
        with patch("api.v1.endpoints.agent.get_config", return_value=_codex_config()), \
             pytest.raises(RuntimeError, match="database read failed"):
            asyncio.run(
                agent_endpoint.agent_chat_stream(
                    agent_endpoint.ChatRequest(
                        message="question",
                        session_id="failed-session",
                        request_id=request_id,
                    ),
                    session_service=session_service,
                )
            )

        with agent_endpoint._ACTIVE_AGENT_STREAMS_LOCK:
            assert request_id not in agent_endpoint._ACTIVE_AGENT_STREAMS
    finally:
        with agent_endpoint._ACTIVE_AGENT_STREAMS_LOCK:
            agent_endpoint._ACTIVE_AGENT_STREAMS.pop(request_id, None)


@pytest.mark.parametrize("failure", ["context preparation failed", "database write failed"])
def test_stream_preparation_failure_emits_no_accepted_and_never_starts_backend(failure: str) -> None:
    executor = _executor()
    executor.prepare_turn.side_effect = RuntimeError(failure)

    async def exercise() -> list[dict]:
        with patch("api.v1.endpoints.agent.asyncio.to_thread", side_effect=_immediate_to_thread), \
             patch("api.v1.endpoints.agent.get_config", return_value=_codex_config()), \
             patch("api.v1.endpoints.agent._build_executor", return_value=executor):
            response = await agent_endpoint.agent_chat_stream(
                agent_endpoint.ChatRequest(message="question", session_id="failed-session"),
                session_service=AgentChatSessionService(),
            )
            return [
                json.loads(chunk.removeprefix("data: ").strip())
                async for chunk in response.body_iterator
            ]

    events = asyncio.run(exercise())
    assert [event["type"] for event in events] == ["error"]
    assert events[0]["error_code"] == "request_not_accepted"
    executor.execute_turn.assert_not_called()


def test_server_selects_actual_backend_for_stream() -> None:
    executor = _executor(_result(backend="codex_app_server"))
    with patch("api.v1.endpoints.agent.asyncio.to_thread", side_effect=_immediate_to_thread), \
         patch("api.v1.endpoints.agent.get_config", return_value=_codex_config()), \
         patch("api.v1.endpoints.agent._build_executor", return_value=executor):
        async def exercise() -> dict:
            response = await agent_endpoint.agent_chat_stream(
                agent_endpoint.ChatRequest(message="分析 AAPL", session_id="actual-backend"),
                session_service=AgentChatSessionService(),
            )
            iterator = response.body_iterator
            first = json.loads((await anext(iterator)).removeprefix("data: ").strip())
            await iterator.aclose()
            return first

        first_event = asyncio.run(exercise())

    assert first_event["type"] == "accepted"
    assert first_event["backend"] == "codex_app_server"


def test_stream_closed_before_the_backend_starts_leaves_nothing_to_cancel() -> None:
    """关流发生在 `accepted` 之后、`run_in_executor` 之前：此时没有 worker，收尾只需不抛异常。

    原来的名字（`..._cancels_backend_when_generator_closes`）承诺的是「关流叫停在跑的 backend」，
    但 `fut` 是在生成器**下一次被推进**时才创建的，拿到 `accepted` 就 `aclose()` 时 worker 根本没起来——
    加断言实测过 `execute_turn` 从未被调用。真正「叫停一个在跑的回合」由
    `test_litellm_disconnect_signals_the_running_turn` 覆盖，这里只钉住这个更早的窗口。
    """
    executor = _executor(_result(backend="codex_app_server", success=False, error_code="cancelled"))

    async def exercise() -> dict:
        with patch("api.v1.endpoints.agent.asyncio.to_thread", side_effect=_immediate_to_thread), \
             patch("api.v1.endpoints.agent.get_config", return_value=_codex_config()), \
             patch("api.v1.endpoints.agent._build_executor", return_value=executor):
            response = await agent_endpoint.agent_chat_stream(
                agent_endpoint.ChatRequest(message="question", session_id="cancel-session"),
                session_service=AgentChatSessionService(),
            )
            iterator = response.body_iterator
            accepted = json.loads((await anext(iterator)).removeprefix("data: ").strip())
            await iterator.aclose()
            return accepted

    accepted = asyncio.run(exercise())
    assert accepted["type"] == "accepted"
    assert accepted["backend"] == "codex_app_server"
    executor.execute_turn.assert_not_called()


def test_codex_stop_waits_for_cleanup_and_emits_one_terminal_event() -> None:
    cancel_event = threading.Event()
    with agent_endpoint._ACTIVE_AGENT_STREAMS_LOCK:
        agent_endpoint._ACTIVE_AGENT_STREAMS["cancel-request"] = cancel_event
    try:
        assert asyncio.run(agent_endpoint.cancel_agent_chat_stream("cancel-request")) == {
            "accepted": True,
            "request_id": "cancel-request",
        }
        assert cancel_event.is_set()
    finally:
        with agent_endpoint._ACTIVE_AGENT_STREAMS_LOCK:
            agent_endpoint._ACTIVE_AGENT_STREAMS.pop("cancel-request", None)


def test_codex_stop_rejects_unknown_or_finished_request() -> None:
    with pytest.raises(Exception) as exc_info:
        asyncio.run(agent_endpoint.cancel_agent_chat_stream("missing-request"))
    assert getattr(exc_info.value, "status_code", None) == 404


def test_litellm_stream_receives_the_cancel_event(tmp_path: Path) -> None:
    executor = _executor(_result(backend="litellm"))
    # The state is read inside the worker call, not from the event afterwards:
    # this iterator closes the response right after the terminal event, which is
    # the client-disconnect path, so the endpoint's ``finally`` may set the very
    # same event object once the worker has already returned.  Reading its state
    # later would report the disconnect, not what the turn started with.
    seen_by_the_worker: list = []

    def _execute(turn, *, progress_callback=None, cancel_event=None):
        seen_by_the_worker.append((cancel_event, cancel_event.is_set()))
        return _result(backend="litellm")

    executor.execute_turn.side_effect = _execute
    with patch("api.middlewares.auth.is_auth_enabled", return_value=False), \
         patch("api.v1.endpoints.agent.asyncio.to_thread", side_effect=_immediate_to_thread), \
         patch("api.v1.endpoints.agent.get_config", return_value=_litellm_config(report_language="en")), \
         patch("api.v1.endpoints.agent._build_executor", return_value=executor):
        events = asyncio.run(
            _collect_stream_events(
                agent_endpoint.ChatRequest(
                    message="question",
                    session_id="litellm-session",
                    context={"report_language": "ko"},
                )
            )
        )

    assert [event["type"] for event in events] == ["accepted", "done"]
    assert events[0]["backend"] == "litellm"
    assert executor.prepare_turn.call_args.kwargs["context"]["report_language"] == "ko"
    assert len(seen_by_the_worker) == 1
    cancel_event_at_call, was_cancelled_at_call = seen_by_the_worker[0]
    assert isinstance(cancel_event_at_call, threading.Event)
    # The turn starts uncancelled; a stop has to arrive after it begins.
    assert was_cancelled_at_call is False


def test_litellm_stop_signals_the_running_stream_and_releases_its_request_id() -> None:
    """End-to-end wiring: the cancel endpoint reaches a LiteLLM turn in flight."""
    request_id = "litellm-cancel"
    started = threading.Event()
    executor = _executor()

    def _execute(turn, *, progress_callback=None, cancel_event=None):
        assert isinstance(cancel_event, threading.Event)
        started.set()
        assert cancel_event.wait(timeout=10) is True
        return _result(backend="litellm", success=False, error_code="cancelled")

    executor.execute_turn.side_effect = _execute

    async def exercise() -> tuple[dict, list[dict], bool]:
        with patch("api.v1.endpoints.agent.get_config", return_value=_litellm_config()), \
             patch("api.v1.endpoints.agent._build_executor", return_value=executor):
            response = await agent_endpoint.agent_chat_stream(
                agent_endpoint.ChatRequest(
                    message="question",
                    session_id="litellm-cancel-session",
                    request_id=request_id,
                ),
                session_service=AgentChatSessionService(),
            )
            registered = request_id in agent_endpoint._ACTIVE_AGENT_STREAMS
            iterator = response.body_iterator
            events = [json.loads((await anext(iterator)).removeprefix("data: ").strip())]
            await asyncio.to_thread(started.wait, 10)
            cancellation = await agent_endpoint.cancel_agent_chat_stream(request_id)
            async for chunk in iterator:
                events.append(json.loads(chunk.removeprefix("data: ").strip()))
        with agent_endpoint._ACTIVE_AGENT_STREAMS_LOCK:
            still_registered = request_id in agent_endpoint._ACTIVE_AGENT_STREAMS
        return cancellation, events, registered and not still_registered

    cancellation, events, released = asyncio.run(exercise())

    assert cancellation == {"accepted": True, "request_id": request_id}
    assert [event["type"] for event in events] == ["accepted", "done"]
    assert events[0]["backend"] == "litellm"
    assert events[1]["error_code"] == "cancelled"
    assert released is True


def test_litellm_stream_rejects_a_second_stream_with_the_same_request_id() -> None:
    """注册表从 codex 专属改成全后端共享后，默认后端重复 request_id 也会被 409 挡下。

    此前 LiteLLM 对重复 request_id 完全宽容，复用/重试同一个 id 的客户端从「能跑」变成「被拒」，
    是这次停止能力改造新引入的对外失败路径；被拒之后原请求必须仍在运行、其 request_id 不能被误释放。
    """
    request_id = "litellm-duplicate"
    started = threading.Event()
    release = threading.Event()
    executor = _executor()

    def _execute(turn, *, progress_callback=None, cancel_event=None):
        started.set()
        assert release.wait(timeout=10) is True
        return _result(backend="litellm")

    executor.execute_turn.side_effect = _execute

    async def exercise() -> tuple[dict, Exception, list[dict]]:
        with patch("api.v1.endpoints.agent.get_config", return_value=_litellm_config()), \
             patch("api.v1.endpoints.agent._build_executor", return_value=executor):
            response = await agent_endpoint.agent_chat_stream(
                agent_endpoint.ChatRequest(
                    message="question",
                    session_id="litellm-duplicate-session",
                    request_id=request_id,
                ),
                session_service=AgentChatSessionService(),
            )
            iterator = response.body_iterator
            accepted = json.loads((await anext(iterator)).removeprefix("data: ").strip())
            await asyncio.to_thread(started.wait, 10)
            with pytest.raises(Exception) as exc_info:
                await agent_endpoint.agent_chat_stream(
                    agent_endpoint.ChatRequest(
                        message="question",
                        session_id="litellm-duplicate-session-2",
                        request_id=request_id,
                    ),
                    session_service=AgentChatSessionService(),
                )
            release.set()
            rest = [
                json.loads(chunk.removeprefix("data: ").strip())
                async for chunk in iterator
            ]
        return accepted, exc_info.value, rest

    accepted, conflict, rest = asyncio.run(exercise())

    assert accepted["type"] == "accepted"
    assert accepted["backend"] == "litellm"
    assert getattr(conflict, "status_code", None) == 409
    # 被 409 挡下的那次调用没有动注册表：原流照常跑完并正常收尾。
    assert conflict.detail["error"] == "request_conflict"
    assert [event["type"] for event in rest] == ["done"]


def test_litellm_disconnect_signals_the_running_turn() -> None:
    """客户端断连（刷新页面）这条路径是「幽灵回复」要修的正主，默认后端此前没有断言。

    `test_agent_chat_stream_cancels_backend_when_generator_closes` 只断言 `accepted` 且用 codex 配置，
    而在拿到 `accepted` 后立刻关流时生成器还没推进到 `run_in_executor`，worker 根本没起来——
    那条用例证明不了「断连真的叫停了一个在跑的回合」。这里先推进生成器让 worker 进到 `execute_turn`，
    再模拟 ASGI 层取消这条流任务，断言：worker 手上那个 event 被 set（API 的 `finally` 用的就是它）、
    回合以 `cancelled` 收口、request_id 随后释放。
    """
    request_id = "litellm-disconnect"
    started = threading.Event()
    observed: list[tuple[threading.Event, bool]] = []
    executor = _executor()

    def _execute(turn, *, progress_callback=None, cancel_event=None):
        assert isinstance(cancel_event, threading.Event)
        started.set()
        seen = (cancel_event, cancel_event.wait(timeout=10))
        observed.append(seen)
        return _result(backend="litellm", success=False, error_code="cancelled")

    executor.execute_turn.side_effect = _execute

    async def exercise() -> dict:
        with patch("api.v1.endpoints.agent.get_config", return_value=_litellm_config()), \
             patch("api.v1.endpoints.agent._build_executor", return_value=executor):
            response = await agent_endpoint.agent_chat_stream(
                agent_endpoint.ChatRequest(
                    message="question",
                    session_id="litellm-disconnect-session",
                    request_id=request_id,
                ),
                session_service=AgentChatSessionService(),
            )
            iterator = response.body_iterator
            accepted = json.loads((await anext(iterator)).removeprefix("data: ").strip())
            # 第二路 anext 才会推进到 run_in_executor；它随后阻塞在 queue.get 上等 worker 产出事件。
            pending = asyncio.ensure_future(anext(iterator))
            await asyncio.to_thread(started.wait, 10)
            assert started.is_set(), "worker 未进入 execute_turn，下面断言的是空路径"
            pending.cancel()
            try:
                await pending
            except asyncio.CancelledError:
                pass
            await iterator.aclose()
        with agent_endpoint._ACTIVE_AGENT_STREAMS_LOCK:
            released = request_id not in agent_endpoint._ACTIVE_AGENT_STREAMS
        return {"accepted": accepted, "released": released}

    result = asyncio.run(exercise())

    assert result["accepted"]["type"] == "accepted"
    assert result["accepted"]["backend"] == "litellm"
    assert len(observed) == 1, "回合没有真的跑起来"
    assert observed[0][1] is True, "断连没有叫停正在跑的 LiteLLM 回合"
    assert result["released"] is True


def test_litellm_non_streaming_error_sanitizes_detail(tmp_path: Path) -> None:
    # 500 错误体不再回传原始异常文本，避免泄露内部细节
    executor = MagicMock()
    executor.chat.side_effect = RuntimeError("legacy failure")
    with patch("api.middlewares.auth.is_auth_enabled", return_value=False), \
         patch("api.v1.endpoints.agent.get_config", return_value=_litellm_config()), \
         patch("api.v1.endpoints.agent._build_executor", return_value=executor):
        response = TestClient(create_app(static_dir=tmp_path / "static")).post(
            "/api/v1/agent/chat",
            json={"message": "question", "session_id": "litellm-error"},
        )
    assert response.status_code == 500
    assert response.json()["message"] == "服务器内部错误"


def test_litellm_streaming_error_follows_accepted(tmp_path: Path) -> None:
    executor = _executor()
    executor.execute_turn.side_effect = RuntimeError("legacy failure")
    with patch("api.middlewares.auth.is_auth_enabled", return_value=False), \
         patch("api.v1.endpoints.agent.asyncio.to_thread", side_effect=_immediate_to_thread), \
         patch("api.v1.endpoints.agent.get_config", return_value=_litellm_config()), \
         patch("api.v1.endpoints.agent._build_executor", return_value=executor):
        events = asyncio.run(
            _collect_stream_events(
                agent_endpoint.ChatRequest(
                    message="question",
                    session_id="litellm-stream-error",
                )
            )
        )

    assert [event["type"] for event in events] == ["accepted", "error"]
    assert events[1]["message"] == "legacy failure"


def test_research_ignores_codex_chat_backend_and_keeps_litellm_route() -> None:
    config = SimpleNamespace(
        agent_backend="codex_app_server",
        is_agent_available=lambda: True,
        agent_deep_research_budget=30000,
        agent_deep_research_timeout=180,
    )
    result = SimpleNamespace(
        success=True,
        report="research report",
        sub_questions=["q1"],
        total_tokens=12,
        error=None,
        timed_out=False,
    )
    research_agent = MagicMock()
    research_agent.research.return_value = result

    with patch("api.v1.endpoints.agent.get_config", return_value=config), \
         patch("src.agent.research.ResearchAgent", return_value=research_agent), \
         patch("src.agent.factory.get_tool_registry", return_value=MagicMock()), \
         patch("src.agent.llm_adapter.LLMToolAdapter", return_value=MagicMock()):
        response = asyncio.run(
            agent_endpoint.agent_research(agent_endpoint.ResearchRequest(question="why"))
        )

    assert response.success is True
    assert response.content == "research report"
    research_agent.research.assert_called_once()


def test_codex_chat_availability_does_not_make_research_available() -> None:
    config = SimpleNamespace(agent_backend="codex_app_server", is_agent_available=lambda: False)
    with patch("api.v1.endpoints.agent.get_config", return_value=config), \
         pytest.raises(Exception) as exc_info:
        asyncio.run(agent_endpoint.agent_research(agent_endpoint.ResearchRequest(question="why")))
    assert getattr(exc_info.value, "status_code", None) == 400


# --- API-side stream wait limit must be derived from the runtime budget ---
#
# The pipeline enforces its own deadline (`agent_orchestrator_timeout_s`, default
# 600s) and emits a terminal event when it expires.  A hardcoded API-side 300s
# fired first on the default config: the stream emitted "分析超时" while the
# worker thread kept running and later persisted an assistant message the user
# never saw arrive.


@pytest.mark.parametrize("budget, expected", [(600, 630.0), (300, 330.0), (60, 90.0)])
def test_stream_wait_limit_is_derived_from_the_runtime_budget(budget: float, expected: float) -> None:
    executor = SimpleNamespace(timeout_seconds=budget)
    assert agent_endpoint._resolve_stream_wait_timeout(executor) == expected
    assert agent_endpoint._resolve_stream_wait_timeout(executor) > budget


@pytest.mark.parametrize(
    "executor",
    [
        SimpleNamespace(timeout_seconds=0),
        SimpleNamespace(timeout_seconds=None),
        SimpleNamespace(),
        SimpleNamespace(timeout_seconds="not-a-number"),
        SimpleNamespace(timeout_seconds=-5),
    ],
)
def test_runtime_without_a_budget_leaves_no_api_side_deadline(executor: object) -> None:
    assert agent_endpoint._resolve_stream_wait_timeout(executor) is None


def test_litellm_stream_wait_limit_follows_the_runtime_budget() -> None:
    executor = _executor(_result(backend="litellm"))
    executor.timeout_seconds = 600
    observed: list = []
    real_wait_for = asyncio.wait_for

    async def recording_wait_for(awaitable, timeout=None):
        observed.append(timeout)
        return await real_wait_for(awaitable, timeout)

    with patch("api.v1.endpoints.agent.asyncio.wait_for", side_effect=recording_wait_for), \
         patch("api.v1.endpoints.agent.asyncio.to_thread", side_effect=_immediate_to_thread), \
         patch("api.v1.endpoints.agent.get_config", return_value=_litellm_config()), \
         patch("api.v1.endpoints.agent._build_executor", return_value=executor):
        events = asyncio.run(
            _collect_stream_events(
                agent_endpoint.ChatRequest(message="question", session_id="litellm-budget")
            )
        )

    assert [event["type"] for event in events] == ["accepted", "done"]
    assert observed[0] == 630.0


def test_codex_stream_keeps_no_api_side_deadline() -> None:
    # Codex owns its backend deadline; a second API timeout would race it.
    executor = _executor(_result(backend="codex_app_server"))
    executor.timeout_seconds = 600
    observed: list = []
    real_wait_for = asyncio.wait_for

    async def recording_wait_for(awaitable, timeout=None):
        observed.append(timeout)
        return await real_wait_for(awaitable, timeout)

    with patch("api.v1.endpoints.agent.asyncio.wait_for", side_effect=recording_wait_for), \
         patch("api.v1.endpoints.agent.asyncio.to_thread", side_effect=_immediate_to_thread), \
         patch("api.v1.endpoints.agent.get_config", return_value=_codex_config()), \
         patch("api.v1.endpoints.agent._build_executor", return_value=executor):
        events = asyncio.run(
            _collect_stream_events(
                agent_endpoint.ChatRequest(message="question", session_id="codex-budget")
            )
        )

    assert [event["type"] for event in events] == ["accepted", "done"]
    assert observed == []


def _fake_skill_manager(*skills):
    manager = MagicMock()
    manager.list_skills.return_value = [
        SimpleNamespace(name=skill_id, display_name=display_name)
        for skill_id, display_name in skills
    ]
    return manager


def test_chat_session_patch_rename_pin_and_clear(tmp_path: Path) -> None:
    db = DatabaseManager(db_url=f"sqlite:///{tmp_path / 'patch.db'}")
    db.save_conversation_message("patch-session", "user", "hello")

    with patch("api.middlewares.auth.is_auth_enabled", return_value=False):
        client = TestClient(create_app(static_dir=tmp_path / "static"))
        renamed = client.patch(
            "/api/v1/agent/chat/sessions/patch-session",
            json={"title": "  我的标题  "},
        )
        assert renamed.status_code == 200
        assert renamed.json() == {
            "session_id": "patch-session",
            "custom_title": "我的标题",
            "pinned": False,
        }

        pinned = client.patch(
            "/api/v1/agent/chat/sessions/patch-session",
            json={"pinned": True},
        )
        assert pinned.status_code == 200
        assert pinned.json() == {
            "session_id": "patch-session",
            "custom_title": "我的标题",
            "pinned": True,
        }

        cleared = client.patch(
            "/api/v1/agent/chat/sessions/patch-session",
            json={"title": "   "},
        )
        assert cleared.status_code == 200
        assert cleared.json() == {
            "session_id": "patch-session",
            "custom_title": None,
            "pinned": True,
        }

        renamed_again = client.patch(
            "/api/v1/agent/chat/sessions/patch-session",
            json={"title": "another"},
        )
        assert renamed_again.json()["custom_title"] == "another"
        cleared_null = client.patch(
            "/api/v1/agent/chat/sessions/patch-session",
            json={"title": None},
        )
        assert cleared_null.json() == {
            "session_id": "patch-session",
            "custom_title": None,
            "pinned": True,
        }

        too_long = client.patch(
            "/api/v1/agent/chat/sessions/patch-session",
            json={"title": "x" * 121},
        )
        assert too_long.status_code == 422


def test_chat_sessions_list_supports_search_and_pin_fields(tmp_path: Path) -> None:
    db = DatabaseManager(db_url=f"sqlite:///{tmp_path / 'sessions.db'}")
    db.save_conversation_message("plain-session", "user", "plain question")
    db.save_conversation_message("pinned-session", "user", "pinned question")
    db.update_conversation_session_title("pinned-session", "Special Report")
    db.set_conversation_session_pinned("pinned-session", True)

    with patch("api.middlewares.auth.is_auth_enabled", return_value=False):
        client = TestClient(create_app(static_dir=tmp_path / "static"))
        all_response = client.get("/api/v1/agent/chat/sessions")
        assert all_response.status_code == 200
        sessions = all_response.json()["sessions"]
        assert [item["session_id"] for item in sessions] == [
            "pinned-session",
            "plain-session",
        ]
        assert sessions[0]["pinned"] is True
        assert sessions[0]["custom_title"] == "Special Report"
        assert sessions[0]["title"] == "Special Report"
        assert sessions[1]["pinned"] is False
        assert sessions[1]["custom_title"] is None
        assert sessions[1]["title"] == "plain question"
        assert set(sessions[0]) >= {
            "session_id",
            "title",
            "message_count",
            "created_at",
            "last_active",
            "pinned",
            "custom_title",
        }

        searched = client.get(
            "/api/v1/agent/chat/sessions",
            params={"q": "special"},
        )
        assert searched.status_code == 200
        assert [item["session_id"] for item in searched.json()["sessions"]] == [
            "pinned-session",
        ]

        by_id = client.get(
            "/api/v1/agent/chat/sessions",
            params={"q": "PLAIN"},
        )
        assert [item["session_id"] for item in by_id.json()["sessions"]] == [
            "plain-session",
        ]

        db.save_conversation_message(
            "body-session",
            "assistant",
            "财报里提到毛利率明显改善",
        )
        body_match = client.get(
            "/api/v1/agent/chat/sessions",
            params={"q": "毛利率"},
        )
        assert body_match.status_code == 200
        body_sessions = body_match.json()["sessions"]
        assert [item["session_id"] for item in body_sessions] == ["body-session"]
        assert body_sessions[0]["match_message_id"] is not None
        assert body_sessions[0]["match_role"] == "assistant"
        assert "毛利率" in body_sessions[0]["match_snippet"]


def test_chat_session_detail_restores_message_metadata_and_active_stock(
    tmp_path: Path,
) -> None:
    db = DatabaseManager(db_url=f"sqlite:///{tmp_path / 'detail.db'}")
    session_id = "detail-session"
    user_id = db.save_conversation_user_turn(session_id, "question", ["technical"])
    assistant_id = db.save_conversation_message(session_id, "assistant", "answer")
    db.save_conversation_message_metadata(
        session_id,
        user_id,
        {"skills": ["technical"], "skill_names": ["技术分析"]},
    )
    db.save_conversation_message_metadata(
        session_id,
        assistant_id,
        {
            "skills": ["technical"],
            "skill_names": ["技术分析"],
            "backend": "litellm",
            "model": "deepseek/deepseek-chat",
            "provider": "deepseek",
            "total_steps": 2,
            "total_tokens": 30,
            "thinking_steps": [{"type": "thinking", "message": "先看行情"}],
            "action_proposals": [{"type": "action_proposal", "proposal_id": "p1"}],
            "action_executions": [{"type": "action_executed", "proposal_id": "p1"}],
            "action_tasks": [{"type": "action_task", "task_id": "t1"}],
        },
    )
    db.set_conversation_session_active_stock(session_id, "600519", "贵州茅台")

    with patch("api.middlewares.auth.is_auth_enabled", return_value=False):
        response = TestClient(create_app(static_dir=tmp_path / "static")).get(
            f"/api/v1/agent/chat/sessions/{session_id}"
        )

    assert response.status_code == 200
    payload = response.json()
    assert payload["messages"][0]["metadata"] == {
        "skills": ["technical"],
        "skill_names": ["技术分析"],
    }
    assert payload["messages"][1]["metadata"]["action_proposals"] == [
        {"type": "action_proposal", "proposal_id": "p1"}
    ]
    assert payload["messages"][1]["metadata"]["total_tokens"] == 30
    assert payload["session_state"] == {
        "selected_skill_ids": ["technical"],
        "active_stock": {"stock_code": "600519", "stock_name": "贵州茅台"},
    }


def test_chat_session_detail_returns_message_window_around_anchor(tmp_path: Path) -> None:
    db = DatabaseManager(db_url=f"sqlite:///{tmp_path / 'anchor.db'}")
    session_id = "anchor-session"
    message_ids = [
        db.save_conversation_message(session_id, "user", f"question-{index}")
        for index in range(8)
    ]

    with patch("api.middlewares.auth.is_auth_enabled", return_value=False):
        response = TestClient(create_app(static_dir=tmp_path / "static")).get(
            f"/api/v1/agent/chat/sessions/{session_id}",
            params={"limit": 5, "anchor_message_id": message_ids[2]},
        )
        invalid = TestClient(create_app(static_dir=tmp_path / "static")).get(
            f"/api/v1/agent/chat/sessions/{session_id}",
            params={"anchor_message_id": 0},
        )

    assert response.status_code == 200
    assert [int(item["id"]) for item in response.json()["messages"]] == message_ids[0:5]
    assert invalid.status_code == 422


def test_stream_emits_message_ids_and_persists_rich_metadata(tmp_path: Path) -> None:
    db = DatabaseManager(db_url=f"sqlite:///{tmp_path / 'stream-meta.db'}")
    session_id = "stream-meta-session"
    user_id = db.save_conversation_message(session_id, "user", "分析 600519")
    assistant_id = db.save_conversation_message(session_id, "assistant", "结论")
    executor = MagicMock()
    executor.prepare_turn.return_value = SimpleNamespace(user_message_id=user_id)
    result = SimpleNamespace(
        success=True,
        content="结论",
        error=None,
        total_steps=2,
        total_tokens=123,
        backend="litellm",
        error_code=None,
        model="deepseek/deepseek-chat",
        provider="deepseek",
        user_message_id=user_id,
        assistant_message_id=assistant_id,
    )

    def _execute(turn, *, progress_callback=None, cancel_event=None):
        progress_callback({"type": "thinking", "message": "先看行情"})
        progress_callback(
            {"type": "tool_start", "tool": "get_realtime_quote", "status": "running"}
        )
        progress_callback(
            {"type": "tool_done", "tool": "get_realtime_quote", "status": "done"}
        )
        progress_callback({"type": "content_delta", "delta": "结论"})
        progress_callback(
            {"type": "action_proposal", "proposal_id": "p1", "kind": "alert"}
        )
        progress_callback(
            {"type": "action_executed", "proposal_id": "p1", "status": "ok"}
        )
        progress_callback({"type": "action_task", "task_id": "t1", "status": "done"})
        return result

    executor.execute_turn.side_effect = _execute
    config = _litellm_config()

    async def exercise() -> list[dict]:
        with patch(
            "api.v1.endpoints.agent.asyncio.to_thread",
            side_effect=_immediate_to_thread,
        ), patch("api.v1.endpoints.agent.get_config", return_value=config), patch(
            "api.v1.endpoints.agent._build_executor", return_value=executor
        ), patch(
            "src.agent.factory.get_skill_manager",
            return_value=_fake_skill_manager(("risk", "风险分析")),
        ):
            response = await agent_endpoint.agent_chat_stream(
                agent_endpoint.ChatRequest(
                    message="分析 600519",
                    session_id=session_id,
                    request_id="stream-meta-request",
                    skills=["risk"],
                    context={"stock_code": "600519", "stock_name": "贵州茅台"},
                ),
                session_service=AgentChatSessionService(db),
            )
            return [
                json.loads(chunk.removeprefix("data: ").strip())
                async for chunk in response.body_iterator
            ]

    events = asyncio.run(exercise())

    accepted = next(event for event in events if event["type"] == "accepted")
    done = next(event for event in events if event["type"] == "done")
    assert accepted["user_message_id"] == user_id
    assert done["user_message_id"] == user_id
    assert done["assistant_message_id"] == assistant_id
    assert done["model"] == "deepseek/deepseek-chat"
    assert done["provider"] == "deepseek"
    assert done["total_steps"] == 2
    assert done["total_tokens"] == 123
    assert done["backend"] == "litellm"
    assert done["error_code"] is None
    assert done["success"] is True
    assert done["content"] == "结论"
    assert done["error"] is None
    tool_start = next(event for event in events if event["type"] == "tool_start")
    assert tool_start["display_name"] == "获取实时行情"

    metadata = db.get_conversation_message_metadata_map(session_id)
    assert metadata[user_id] == {
        "skills": ["risk"],
        "skill_names": ["风险分析"],
    }
    assistant_meta = metadata[assistant_id]
    assert assistant_meta["skills"] == ["risk"]
    assert assistant_meta["skill_names"] == ["风险分析"]
    assert assistant_meta["backend"] == "litellm"
    assert assistant_meta["model"] == "deepseek/deepseek-chat"
    assert assistant_meta["provider"] == "deepseek"
    assert assistant_meta["total_steps"] == 2
    assert assistant_meta["total_tokens"] == 123
    assert [step["type"] for step in assistant_meta["thinking_steps"]] == [
        "thinking",
        "tool_start",
        "tool_done",
    ]
    assert assistant_meta["thinking_steps"][1]["display_name"] == "获取实时行情"
    assert assistant_meta["action_proposals"] == [
        {"type": "action_proposal", "proposal_id": "p1", "kind": "alert"}
    ]
    assert assistant_meta["action_executions"] == [
        {"type": "action_executed", "proposal_id": "p1", "status": "ok"}
    ]
    assert assistant_meta["action_tasks"] == [
        {"type": "action_task", "task_id": "t1", "status": "done"}
    ]
    assert db.get_conversation_session_meta(session_id)["active_stock_code"] == "600519"
    assert db.get_conversation_session_meta(session_id)["active_stock_name"] == "贵州茅台"

    restored = db.get_conversation_messages(session_id)
    assert restored[0]["metadata"]["skill_names"] == ["风险分析"]
    assert restored[1]["metadata"]["action_tasks"][0]["task_id"] == "t1"


def test_sync_chat_persists_basic_metadata_and_active_stock(tmp_path: Path) -> None:
    db = DatabaseManager(db_url=f"sqlite:///{tmp_path / 'sync-meta.db'}")
    session_id = "sync-meta-session"
    user_id = db.save_conversation_message(session_id, "user", "question")
    assistant_id = db.save_conversation_message(session_id, "assistant", "answer")
    executor = MagicMock()
    executor.chat.return_value = SimpleNamespace(
        success=True,
        content="answer",
        error=None,
        total_steps=3,
        total_tokens=45,
        backend="litellm",
        model="deepseek/deepseek-chat",
        provider="deepseek",
        user_message_id=user_id,
        assistant_message_id=assistant_id,
    )
    config = _litellm_config()

    with patch("api.middlewares.auth.is_auth_enabled", return_value=False), \
         patch("api.v1.endpoints.agent.get_config", return_value=config), \
         patch("api.v1.endpoints.agent._build_executor", return_value=executor), \
         patch(
             "src.agent.factory.get_skill_manager",
             return_value=_fake_skill_manager(("risk", "风险分析")),
         ):
        response = TestClient(create_app(static_dir=tmp_path / "static")).post(
            "/api/v1/agent/chat",
            json={
                "message": "question",
                "session_id": session_id,
                "skills": ["risk"],
                "context": {"stock_code": "600519", "stock_name": "贵州茅台"},
            },
        )

    assert response.status_code == 200
    metadata = db.get_conversation_message_metadata_map(session_id)
    assert metadata[user_id] == {"skills": ["risk"], "skill_names": ["风险分析"]}
    assert metadata[assistant_id] == {
        "skills": ["risk"],
        "skill_names": ["风险分析"],
        "backend": "litellm",
        "model": "deepseek/deepseek-chat",
        "provider": "deepseek",
        "total_steps": 3,
        "total_tokens": 45,
    }
    session_meta = db.get_conversation_session_meta(session_id)
    assert session_meta["active_stock_code"] == "600519"
    assert session_meta["active_stock_name"] == "贵州茅台"


def _research_config():
    return SimpleNamespace(
        agent_backend="litellm",
        is_agent_available=lambda: True,
        agent_deep_research_budget=30000,
        agent_deep_research_timeout=180,
    )


def test_research_persists_successful_report_into_session(tmp_path: Path) -> None:
    db = DatabaseManager(db_url=f"sqlite:///{tmp_path / 'research.db'}")
    service = AgentChatSessionService(db)
    result = SimpleNamespace(
        success=True,
        report="## research report",
        sub_questions=["q1", "q2"],
        total_tokens=123,
        error=None,
        timed_out=False,
        cancelled=False,
    )
    research_agent = MagicMock()
    research_agent.research.return_value = result

    with patch("api.v1.endpoints.agent.get_config", return_value=_research_config()), \
         patch("src.agent.research.ResearchAgent", return_value=research_agent), \
         patch("src.agent.factory.get_tool_registry", return_value=MagicMock()), \
         patch("src.agent.llm_adapter.LLMToolAdapter", return_value=MagicMock()), \
         patch("api.v1.endpoints.agent.AgentChatSessionService", return_value=service):
        response = asyncio.run(
            agent_endpoint.agent_research(
                agent_endpoint.ResearchRequest(
                    question="为什么景气度向上",
                    stock_code="600519",
                    session_id="research-session",
                    request_id="research-req-1",
                )
            )
        )

    assert response.success is True
    assert response.session_id == "research-session"
    assert response.user_message_id is not None
    assert response.assistant_message_id is not None
    assert response.request_id == "research-req-1"
    messages = db.get_conversation_messages("research-session")
    assert [message["content"] for message in messages] == [
        "为什么景气度向上",
        "## research report",
    ]
    metadata = db.get_conversation_message_metadata_map("research-session")
    assert metadata[response.user_message_id]["research"] is True
    assert metadata[response.assistant_message_id]["research"] is True
    assert metadata[response.assistant_message_id]["research_sources"] == [
        "Sub-question 1: q1",
        "Sub-question 2: q2",
    ]
    assert metadata[response.assistant_message_id]["total_tokens"] == 123
    assert db.get_conversation_session_meta("research-session")["active_stock_code"] == "600519"


def test_research_cancelled_result_is_not_persisted(tmp_path: Path) -> None:
    db = DatabaseManager(db_url=f"sqlite:///{tmp_path / 'research-cancelled.db'}")
    service = AgentChatSessionService(db)
    result = SimpleNamespace(
        success=False,
        report="",
        sub_questions=["q1"],
        total_tokens=0,
        error="Deep research cancelled",
        timed_out=False,
        cancelled=True,
    )
    research_agent = MagicMock()
    research_agent.research.return_value = result

    with patch("api.v1.endpoints.agent.get_config", return_value=_research_config()), \
         patch("src.agent.research.ResearchAgent", return_value=research_agent), \
         patch("src.agent.factory.get_tool_registry", return_value=MagicMock()), \
         patch("src.agent.llm_adapter.LLMToolAdapter", return_value=MagicMock()), \
         patch("api.v1.endpoints.agent.AgentChatSessionService", return_value=service):
        response = asyncio.run(
            agent_endpoint.agent_research(
                agent_endpoint.ResearchRequest(
                    question="为什么景气度向上",
                    session_id="research-cancel-session",
                )
            )
        )

    assert response.success is False
    assert response.cancelled is True
    assert response.session_id is None
    assert db.get_conversation_messages("research-cancel-session") == []
    assert db.get_conversation_message_metadata_map("research-cancel-session") == {}
    assert db.get_conversation_session_meta("research-cancel-session")["active_stock_code"] is None


def test_research_cancel_endpoint_signals_active_request() -> None:
    event = threading.Event()
    request_id = "research-cancel-endpoint"
    with agent_endpoint._ACTIVE_RESEARCH_LOCK:
        agent_endpoint._ACTIVE_RESEARCH[request_id] = event
    try:
        accepted = asyncio.run(agent_endpoint.cancel_agent_research(request_id))
        missing = asyncio.run(agent_endpoint.cancel_agent_research("missing-request"))
    finally:
        with agent_endpoint._ACTIVE_RESEARCH_LOCK:
            agent_endpoint._ACTIVE_RESEARCH.pop(request_id, None)

    assert accepted.accepted is True
    assert accepted.request_id == request_id
    assert event.is_set()
    assert missing.accepted is False


def test_research_rejects_duplicate_active_request_id() -> None:
    event = threading.Event()
    request_id = "research-duplicate"
    with agent_endpoint._ACTIVE_RESEARCH_LOCK:
        agent_endpoint._ACTIVE_RESEARCH[request_id] = event
    try:
        with patch("api.v1.endpoints.agent.get_config", return_value=_research_config()), \
             pytest.raises(Exception) as exc_info:
            asyncio.run(
                agent_endpoint.agent_research(
                    agent_endpoint.ResearchRequest(
                        question="why",
                        request_id=request_id,
                    )
                )
            )
    finally:
        with agent_endpoint._ACTIVE_RESEARCH_LOCK:
            agent_endpoint._ACTIVE_RESEARCH.pop(request_id, None)

    assert getattr(exc_info.value, "status_code", None) == 409


def test_stream_replacement_deletes_previous_turn_before_preparing_new_turn(tmp_path: Path) -> None:
    db = DatabaseManager(db_url=f"sqlite:///{tmp_path / 'replace.db'}")
    session_id = "replace-stream-session"
    db.save_conversation_message(session_id, "user", "first question")
    db.save_conversation_message(session_id, "assistant", "first answer")
    old_user_id = db.save_conversation_message(session_id, "user", "retry question")
    old_assistant_id = db.save_conversation_message(session_id, "assistant", "[分析失败] 上游超时")
    session_service = AgentChatSessionService(db)
    executor = _executor(_result(backend="litellm"))

    async def exercise() -> list[dict]:
        with patch("api.v1.endpoints.agent.asyncio.to_thread", side_effect=_immediate_to_thread), \
             patch("api.v1.endpoints.agent.get_config", return_value=_litellm_config()), \
             patch("api.v1.endpoints.agent._build_executor", return_value=executor):
            response = await agent_endpoint.agent_chat_stream(
                agent_endpoint.ChatRequest(
                    message="retry question",
                    session_id=session_id,
                    request_id="replace-stream-request",
                    replace_assistant_message_id=old_assistant_id,
                ),
                session_service=session_service,
            )
            return [
                json.loads(chunk.removeprefix("data: ").strip())
                async for chunk in response.body_iterator
            ]

    events = asyncio.run(exercise())

    assert [event["type"] for event in events] == ["accepted", "done"]
    executor.prepare_turn.assert_called_once()
    remaining = db.get_conversation_messages(session_id)
    assert [message["content"] for message in remaining] == [
        "first question",
        "first answer",
    ]
    remaining_ids = {int(message["id"]) for message in remaining}
    assert remaining_ids.isdisjoint({old_user_id, old_assistant_id})


def test_research_stream_emits_progress_and_persists_final_report(tmp_path: Path) -> None:
    db = DatabaseManager(db_url=f"sqlite:///{tmp_path / 'research-stream.db'}")
    service = AgentChatSessionService(db)
    result = SimpleNamespace(
        success=True,
        report="## streamed research report",
        sub_questions=["q1", "q2"],
        total_tokens=123,
        error=None,
        timed_out=False,
        cancelled=False,
    )

    def fake_research(
        question,
        context=None,
        progress_callback=None,
        timeout_seconds=None,
        cancel_event=None,
    ):
        if progress_callback is not None:
            progress_callback({
                "type": "research_phase",
                "phase": "decompose",
                "message": "Decomposing research query...",
            })
            progress_callback({
                "type": "research_phase",
                "phase": "search",
                "message": "Researching (1/2): q1...",
                "progress": 0.5,
                "index": 1,
                "total": 2,
                "question": "q1",
            })
            progress_callback({
                "type": "research_phase",
                "phase": "synthesize",
                "message": "Synthesising research report...",
            })
        return result

    research_agent = MagicMock()
    research_agent.research.side_effect = fake_research

    async def collect() -> list[dict]:
        with patch("api.v1.endpoints.agent.get_config", return_value=_research_config()), \
             patch("src.agent.research.ResearchAgent", return_value=research_agent), \
             patch("src.agent.factory.get_tool_registry", return_value=MagicMock()), \
             patch("src.agent.llm_adapter.LLMToolAdapter", return_value=MagicMock()), \
             patch("api.v1.endpoints.agent.AgentChatSessionService", return_value=service):
            response = await agent_endpoint.agent_research_stream(
                agent_endpoint.ResearchRequest(
                    question="为什么景气度向上",
                    stock_code="600519",
                    session_id="research-stream-session",
                    request_id="research-stream-req",
                )
            )
            return [
                json.loads(chunk.removeprefix("data: ").strip())
                async for chunk in response.body_iterator
            ]

    events = asyncio.run(collect())

    assert [event["type"] for event in events][-1] == "done"
    progress_events = [event for event in events if event["type"] == "progress"]
    assert [event["phase"] for event in progress_events] == [
        "decompose",
        "search",
        "synthesize",
    ]
    search_event = progress_events[1]
    assert search_event["progress"] == 0.5
    assert search_event["index"] == 1
    assert search_event["total"] == 2
    assert search_event["question"] == "q1"
    done = events[-1]
    assert done["success"] is True
    assert done["content"] == "## streamed research report"
    assert done["session_id"] == "research-stream-session"
    assert done["request_id"] == "research-stream-req"
    assert [message["content"] for message in db.get_conversation_messages("research-stream-session")] == [
        "为什么景气度向上",
        "## streamed research report",
    ]
    with agent_endpoint._ACTIVE_RESEARCH_LOCK:
        assert "research-stream-req" not in agent_endpoint._ACTIVE_RESEARCH


def test_research_stream_turns_runtime_error_into_error_event(tmp_path: Path) -> None:
    research_agent = MagicMock()
    research_agent.research.side_effect = RuntimeError("boom")

    async def collect() -> list[dict]:
        with patch("api.v1.endpoints.agent.get_config", return_value=_research_config()), \
             patch("src.agent.research.ResearchAgent", return_value=research_agent), \
             patch("src.agent.factory.get_tool_registry", return_value=MagicMock()), \
             patch("src.agent.llm_adapter.LLMToolAdapter", return_value=MagicMock()):
            response = await agent_endpoint.agent_research_stream(
                agent_endpoint.ResearchRequest(
                    question="为什么景气度向上",
                    request_id="research-stream-error",
                )
            )
            return [
                json.loads(chunk.removeprefix("data: ").strip())
                async for chunk in response.body_iterator
            ]

    events = asyncio.run(collect())

    assert events == [{"type": "error", "message": "服务器内部错误"}]
    with agent_endpoint._ACTIVE_RESEARCH_LOCK:
        assert "research-stream-error" not in agent_endpoint._ACTIVE_RESEARCH


def test_research_stream_background_task_releases_unstarted_request() -> None:
    async def exercise() -> None:
        with patch("api.v1.endpoints.agent.get_config", return_value=_research_config()):
            response = await agent_endpoint.agent_research_stream(
                agent_endpoint.ResearchRequest(
                    question="为什么景气度向上",
                    request_id="research-stream-unstarted",
                )
            )
            with agent_endpoint._ACTIVE_RESEARCH_LOCK:
                assert "research-stream-unstarted" in agent_endpoint._ACTIVE_RESEARCH
            assert response.background is not None
            await response.background()
            with agent_endpoint._ACTIVE_RESEARCH_LOCK:
                assert "research-stream-unstarted" not in agent_endpoint._ACTIVE_RESEARCH

    asyncio.run(exercise())


def test_stream_edit_replacement_deletes_edited_message_and_later_turns(tmp_path: Path) -> None:
    db = DatabaseManager(db_url=f"sqlite:///{tmp_path / 'edit-replace.db'}")
    session_id = "edit-stream-session"
    db.save_conversation_message(session_id, "user", "kept question")
    db.save_conversation_message(session_id, "assistant", "kept answer")
    edited_user_id = db.save_conversation_message(session_id, "user", "old edit question")
    db.save_conversation_message(session_id, "assistant", "old edit answer")
    db.save_conversation_message(session_id, "user", "later question")
    db.save_conversation_message(session_id, "assistant", "later answer")
    session_service = AgentChatSessionService(db)
    executor = _executor(_result(backend="litellm"))

    async def exercise() -> list[dict]:
        with patch("api.v1.endpoints.agent.asyncio.to_thread", side_effect=_immediate_to_thread), \
             patch("api.v1.endpoints.agent.get_config", return_value=_litellm_config()), \
             patch("api.v1.endpoints.agent._build_executor", return_value=executor):
            response = await agent_endpoint.agent_chat_stream(
                agent_endpoint.ChatRequest(
                    message="new edit question",
                    session_id=session_id,
                    request_id="edit-stream-request",
                    replace_user_message_id=edited_user_id,
                ),
                session_service=session_service,
            )
            return [
                json.loads(chunk.removeprefix("data: ").strip())
                async for chunk in response.body_iterator
            ]

    events = asyncio.run(exercise())

    assert [event["type"] for event in events] == ["accepted", "done"]
    remaining = db.get_conversation_messages(session_id)
    assert [message["content"] for message in remaining] == [
        "kept question",
        "kept answer",
    ]
    assert all(int(message["id"]) < edited_user_id for message in remaining)


def test_sync_chat_edit_replacement_invokes_truncation_before_execution(tmp_path: Path) -> None:
    db = DatabaseManager(db_url=f"sqlite:///{tmp_path / 'edit-sync.db'}")
    session_id = "edit-sync-session"
    db.save_conversation_message(session_id, "user", "keep?")
    edited_user_id = db.save_conversation_message(session_id, "user", "old edit question")
    db.save_conversation_message(session_id, "assistant", "old answer")
    session_service = AgentChatSessionService(db)
    executor = _executor(_result(backend="litellm"))
    executor.chat.return_value = _result(backend="litellm")

    async def exercise():
        with patch("api.v1.endpoints.agent.asyncio.to_thread", side_effect=_immediate_to_thread), \
             patch("api.v1.endpoints.agent.get_config", return_value=_litellm_config()), \
             patch("api.v1.endpoints.agent._build_executor", return_value=executor), \
             patch("api.v1.endpoints.agent._schedule_context_prewarm"):
            return await agent_endpoint.agent_chat(
                agent_endpoint.ChatRequest(
                    message="new edit question",
                    session_id=session_id,
                    replace_user_message_id=edited_user_id,
                ),
                session_service=session_service,
            )

    response = asyncio.run(exercise())

    assert response.success is True
    remaining = db.get_conversation_messages(session_id)
    assert [message["content"] for message in remaining] == ["keep?"]
