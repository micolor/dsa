# -*- coding: utf-8 -*-
"""Answer evidence, long-term memory, and message feedback regressions."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from api.app import create_app
from api.v1.endpoints import agent as agent_endpoint
from src.agent.executor import prepare_agent_chat
from src.config import Config
from src.services.agent_memory_service import (
    AgentMemoryService,
    AgentMemoryValidationError,
    build_memory_prompt_section,
)
from src.storage import DatabaseManager


def setup_function() -> None:
    DatabaseManager.reset_instance()
    Config.reset_instance()


def teardown_function() -> None:
    DatabaseManager.reset_instance()
    Config.reset_instance()


def test_build_evidence_redacts_arguments_and_reports_gaps() -> None:
    result = SimpleNamespace(
        tool_calls_log=[
            {
                "step": 1,
                "tool": "get_realtime_quote",
                "arguments": {"stock_code": "600519", "api_key": "secret-value"},
                "success": True,
                "duration": 0.234,
                "cached": True,
            },
            {
                "step": 2,
                "tool": "search_stock_news",
                "arguments": {"stock_code": "600519"},
                "success": False,
                "duration": 10.0,
                "timeout": True,
                "error": "Tool execution timed out after 10.00s",
            },
        ]
    )
    events = [
        {"type": "pipeline_timeout", "message": "分析超时"},
        {"type": "pipeline_budget_skipped", "message": "预算不足"},
        {"type": "stage_done", "stage": "intel", "status": "failed", "message": "情报阶段失败"},
    ]

    evidence = agent_endpoint._build_evidence(
        result,
        events,
        generated_at="2026-12-20T10:00:00+08:00",
    )

    assert evidence["generated_at"] == "2026-12-20T10:00:00+08:00"
    assert [tool["tool"] for tool in evidence["tools"]] == [
        "get_realtime_quote",
        "search_stock_news",
    ]
    first = evidence["tools"][0]
    assert first["display_name"] == "获取实时行情"
    assert "secret-value" not in first["arguments"]
    assert "[已脱敏]" in first["arguments"]
    assert first["cached"] is True
    assert first["timestamp"] == "2026-12-20T10:00:00+08:00"
    second = evidence["tools"][1]
    assert second["success"] is False
    assert second["timeout"] is True
    assert second["error"].startswith("Tool execution timed out")

    gap_types = [gap["type"] for gap in evidence["data_gaps"]]
    assert gap_types == [
        "tool_timeout",
        "pipeline_timeout",
        "pipeline_budget_skipped",
        "stage_failed",
    ]


def test_build_turn_metadata_persists_evidence_only_when_present() -> None:
    result = SimpleNamespace(
        backend="litellm",
        model="m",
        provider="p",
        total_steps=1,
        total_tokens=10,
        tool_calls_log=[
            {"step": 1, "tool": "get_portfolio_snapshot", "arguments": {}, "success": True}
        ],
    )
    _, metadata = agent_endpoint._build_turn_metadata(
        SimpleNamespace(),
        [],
        result,
        backend_id="litellm",
    )
    assert metadata["evidence"]["tools"][0]["tool"] == "get_portfolio_snapshot"

    empty_result = SimpleNamespace(
        backend="litellm",
        tool_calls_log=[],
    )
    _, empty_metadata = agent_endpoint._build_turn_metadata(
        SimpleNamespace(),
        [],
        empty_result,
        backend_id="litellm",
    )
    assert "evidence" not in empty_metadata


def test_memory_service_crud_and_prompt_section(tmp_path: Path) -> None:
    db = DatabaseManager(db_url=f"sqlite:///{tmp_path / 'memory.db'}")
    service = AgentMemoryService(db)

    first = service.create_memory(category="preference", content="回答先给结论，再列依据")
    second = service.create_memory(category="context", content="我主要关注 A 股半导体")
    assert service.list_memories()[0]["id"] == second["id"]

    updated = service.update_memory(first["id"], content="回答尽量简洁，先给结论")
    assert updated["content"] == "回答尽量简洁，先给结论"

    section = build_memory_prompt_section(db)
    assert "用户长期记忆" in section
    assert "回答尽量简洁，先给结论" in section
    assert "我主要关注 A 股半导体" in section

    with pytest.raises(AgentMemoryValidationError):
        service.create_memory(category="bad", content="x")
    with pytest.raises(AgentMemoryValidationError):
        service.create_memory(category="preference", content="   ")
    with pytest.raises(AgentMemoryValidationError):
        service.update_memory(first["id"], content="x" * 501)

    assert service.delete_memory(first["id"]) is True
    assert service.delete_memory(first["id"]) is False
    assert service.clear_memories() == 1
    assert service.list_memories() == []
    assert build_memory_prompt_section(db) == ""


def test_memory_prompt_is_injected_into_chat_system_prompt(tmp_path: Path) -> None:
    db = DatabaseManager(db_url=f"sqlite:///{tmp_path / 'prompt-memory.db'}")
    AgentMemoryService(db).create_memory(
        category="preference",
        content="回答时优先关注回撤风险",
    )
    config = SimpleNamespace(agent_chat_site_operations_enabled=True)
    with patch(
        "src.agent.executor.build_agent_chat_context_bundle",
        return_value=SimpleNamespace(context_messages=[], diagnostics={}),
    ), patch(
        "src.agent.executor.build_visible_chat_history",
        return_value=[],
    ):
        prepared = prepare_agent_chat(
            message="我的持仓怎么样",
            session_id="memory-session",
            context=None,
            config=config,
            context_llm_adapter=object(),
            skill_instructions="",
            default_skill_policy="",
            use_legacy_default_prompt=False,
            use_codex_prompt=False,
            include_provider_trace=True,
        )
    assert "## 用户长期记忆" in prepared.system_prompt
    assert "回答时优先关注回撤风险" in prepared.system_prompt


def test_memory_and_feedback_endpoints(tmp_path: Path) -> None:
    db = DatabaseManager(db_url=f"sqlite:///{tmp_path / 'agent-api.db'}")
    session_id = "feedback-session"
    user_id = db.save_conversation_message(session_id, "user", "持仓怎么样")
    assistant_id = db.save_conversation_message(session_id, "assistant", "持仓很稳健")
    app = create_app(static_dir=tmp_path / "static")

    with patch("api.middlewares.auth.is_auth_enabled", return_value=False):
        client = TestClient(app)

        created = client.post(
            "/api/v1/agent/memories",
            json={"category": "preference", "content": "多给风险提示"},
        )
        assert created.status_code == 200
        memory_id = created.json()["memory"]["id"]
        listed = client.get("/api/v1/agent/memories")
        assert listed.status_code == 200
        assert listed.json()["items"][0]["content"] == "多给风险提示"

        updated = client.patch(
            f"/api/v1/agent/memories/{memory_id}",
            json={"content": "回答简洁一点"},
        )
        assert updated.status_code == 200
        assert updated.json()["memory"]["content"] == "回答简洁一点"

        bad = client.post(
            "/api/v1/agent/memories",
            json={"category": "unknown", "content": "x"},
        )
        assert bad.status_code == 400

        feedback = client.put(
            f"/api/v1/agent/messages/{assistant_id}/feedback",
            json={"rating": "down", "reason_code": "wrong_data", "comment": "价格不对"},
        )
        assert feedback.status_code == 200
        payload = feedback.json()["feedback"]
        assert payload["rating"] == "down"
        assert payload["reason_code"] == "wrong_data"
        assert payload["session_id"] == session_id

        detail = client.get(f"/api/v1/agent/chat/sessions/{session_id}")
        assert detail.status_code == 200
        assistant_message = next(
            message for message in detail.json()["messages"] if int(message["id"]) == assistant_id
        )
        assert assistant_message["feedback"]["rating"] == "down"

        up = client.put(
            f"/api/v1/agent/messages/{assistant_id}/feedback",
            json={"rating": "up", "reason_code": "wrong_data"},
        )
        assert up.status_code == 200
        assert up.json()["feedback"]["reason_code"] is None

        invalid_target = client.put(
            f"/api/v1/agent/messages/{user_id}/feedback",
            json={"rating": "up"},
        )
        assert invalid_target.status_code == 400
        invalid_rating = client.put(
            f"/api/v1/agent/messages/{assistant_id}/feedback",
            json={"rating": "meh"},
        )
        assert invalid_rating.status_code == 400

        removed = client.delete(f"/api/v1/agent/messages/{assistant_id}/feedback")
        assert removed.status_code == 200
        assert removed.json()["deleted"] == 1

        deleted_memory = client.delete(f"/api/v1/agent/memories/{memory_id}")
        assert deleted_memory.status_code == 200
        assert client.delete(f"/api/v1/agent/memories/{memory_id}").status_code == 404
