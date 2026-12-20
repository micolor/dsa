# -*- coding: utf-8 -*-
"""Agent Chat session service tests."""

from types import SimpleNamespace
from unittest.mock import patch

from src.services.agent_chat_session_service import AgentChatSessionService
from src.storage import DatabaseManager


def test_skill_selection_distinguishes_inherit_clear_and_explicit() -> None:
    db = DatabaseManager(db_url="sqlite:///:memory:")
    service = AgentChatSessionService(db)
    config = SimpleNamespace()

    new_selection = service.resolve_skill_selection(config, "new-session", None)
    assert new_selection.effective_skill_ids is None
    assert new_selection.selected_skill_ids_update is None

    db.save_conversation_user_turn(
        "saved-session",
        "question",
        ["technical", "risk"],
    )
    inherited = service.resolve_skill_selection(config, "saved-session", None)
    assert inherited.effective_skill_ids == ["technical", "risk"]
    assert inherited.selected_skill_ids_update is None

    cleared = service.resolve_skill_selection(config, "saved-session", [])
    assert cleared.effective_skill_ids == []
    assert cleared.selected_skill_ids_update == []

    with patch(
        "src.services.agent_chat_session_service.normalize_requested_skill_ids",
        return_value=["technical"],
    ) as normalize:
        explicit = service.resolve_skill_selection(
            config,
            "saved-session",
            [" technical ", "technical", "unknown"],
        )

    assert explicit.effective_skill_ids == ["technical"]
    assert explicit.selected_skill_ids_update == ["technical"]
    normalize.assert_called_once_with(
        config,
        [" technical ", "technical", "unknown"],
    )


def test_all_invalid_nonempty_selection_inherits_without_clearing_state() -> None:
    db = DatabaseManager(db_url="sqlite:///:memory:")
    service = AgentChatSessionService(db)
    config = SimpleNamespace()
    db.save_conversation_user_turn(
        "saved-session",
        "first question",
        ["technical"],
    )

    with patch(
        "src.services.agent_chat_session_service.normalize_requested_skill_ids",
        return_value=[],
    ):
        inherited = service.resolve_skill_selection(
            config,
            "saved-session",
            ["old_technical"],
        )

    assert inherited.effective_skill_ids == ["technical"]
    assert inherited.selected_skill_ids_update is None

    db.save_conversation_user_turn(
        "saved-session",
        "follow-up",
        inherited.selected_skill_ids_update,
    )
    assert db.get_conversation_session_selected_skill_ids("saved-session") == [
        "technical"
    ]


def test_all_invalid_nonempty_selection_uses_implicit_default_without_state() -> None:
    db = DatabaseManager(db_url="sqlite:///:memory:")
    service = AgentChatSessionService(db)

    with patch(
        "src.services.agent_chat_session_service.normalize_requested_skill_ids",
        return_value=[],
    ):
        inherited = service.resolve_skill_selection(
            SimpleNamespace(),
            "new-session",
            ["unknown"],
        )

    assert inherited.effective_skill_ids is None
    assert inherited.selected_skill_ids_update is None
    assert db.get_conversation_session_selected_skill_ids("new-session") is None


def test_session_detail_preserves_missing_persisted_state() -> None:
    db = DatabaseManager(db_url="sqlite:///:memory:")
    service = AgentChatSessionService(db)
    db.save_conversation_message("legacy-session", "user", "legacy question")

    detail = service.get_session_detail(
        "legacy-session",
        limit=100,
    )

    assert [message["content"] for message in detail.messages] == ["legacy question"]
    assert detail.selected_skill_ids is None
    assert db.get_conversation_session_selected_skill_ids("legacy-session") is None


def test_delete_turn_for_replacement_prunes_pair_metadata_summary_and_provider_trace() -> None:
    db = DatabaseManager(db_url="sqlite:///:memory:")
    service = AgentChatSessionService(db)
    session_id = "replace-session"
    user_1 = db.save_conversation_message(session_id, "user", "first question")
    assistant_1 = db.save_conversation_message(session_id, "assistant", "first answer")
    user_2 = db.save_conversation_message(session_id, "user", "retry question")
    assistant_2 = db.save_conversation_message(session_id, "assistant", "failed answer")
    for message_id in (user_1, assistant_1, user_2, assistant_2):
        db.save_conversation_message_metadata(
            session_id,
            message_id,
            {"marker": message_id},
        )
    db.save_agent_provider_turn(
        session_id=session_id,
        run_id="run-1",
        provider="deepseek",
        model="deepseek/deepseek-chat",
        anchor_user_message_id=user_2,
        anchor_assistant_message_id=assistant_2,
        messages=[{"role": "assistant", "content": "trace"}],
        contains_reasoning=False,
        contains_tool_calls=False,
        contains_thinking_blocks=False,
        must_roundtrip=True,
        estimated_tokens=10,
    )
    db.upsert_conversation_summary(
        session_id,
        "summary covering replaced turn",
        assistant_2,
        4,
        80,
    )

    deleted = service.delete_turn_for_replacement(session_id, assistant_2)

    assert deleted == [user_2, assistant_2]
    remaining = db.get_conversation_messages(session_id)
    assert [int(message["id"]) for message in remaining] == [user_1, assistant_1]
    assert sorted(db.get_conversation_message_metadata_map(session_id)) == [user_1, assistant_1]
    assert db.get_conversation_summary(session_id) is None
    assert db.get_agent_provider_turns(session_id, must_roundtrip_only=True) == []


def test_delete_turn_for_replacement_ignores_non_assistant_or_wrong_session() -> None:
    db = DatabaseManager(db_url="sqlite:///:memory:")
    service = AgentChatSessionService(db)
    session_id = "replace-guard-session"
    user_id = db.save_conversation_message(session_id, "user", "question")
    assistant_id = db.save_conversation_message(session_id, "assistant", "answer")

    assert service.delete_turn_for_replacement(session_id, user_id) == []
    assert service.delete_turn_for_replacement("other-session", assistant_id) == []
    assert [int(message["id"]) for message in db.get_conversation_messages(session_id)] == [
        user_id,
        assistant_id,
    ]


def test_delete_messages_from_user_prunes_the_turn_and_every_later_message() -> None:
    db = DatabaseManager(db_url="sqlite:///:memory:")
    service = AgentChatSessionService(db)
    session_id = "edit-replace-session"
    user_1 = db.save_conversation_message(session_id, "user", "first question")
    assistant_1 = db.save_conversation_message(session_id, "assistant", "first answer")
    user_2 = db.save_conversation_message(session_id, "user", "edit me")
    assistant_2 = db.save_conversation_message(session_id, "assistant", "old answer")
    user_3 = db.save_conversation_message(session_id, "user", "later question")
    assistant_3 = db.save_conversation_message(session_id, "assistant", "later answer")
    for message_id in (user_1, assistant_1, user_2, assistant_2, user_3, assistant_3):
        db.save_conversation_message_metadata(session_id, message_id, {"marker": message_id})
    db.save_agent_provider_turn(
        session_id=session_id,
        run_id="run-edit",
        provider="deepseek",
        model="deepseek/deepseek-chat",
        anchor_user_message_id=user_2,
        anchor_assistant_message_id=assistant_2,
        messages=[{"role": "assistant", "content": "trace"}],
        contains_reasoning=False,
        contains_tool_calls=False,
        contains_thinking_blocks=False,
        must_roundtrip=True,
        estimated_tokens=10,
    )
    db.upsert_conversation_summary(
        session_id,
        "summary covering overwritten tail",
        assistant_3,
        6,
        120,
    )

    deleted = service.delete_messages_from_user_for_replacement(session_id, user_2)

    assert deleted == [user_2, assistant_2, user_3, assistant_3]
    remaining = db.get_conversation_messages(session_id)
    assert [int(message["id"]) for message in remaining] == [user_1, assistant_1]
    assert sorted(db.get_conversation_message_metadata_map(session_id)) == [user_1, assistant_1]
    assert db.get_conversation_summary(session_id) is None
    assert db.get_agent_provider_turns(session_id, must_roundtrip_only=True) == []


def test_delete_messages_from_user_ignores_non_user_or_wrong_session() -> None:
    db = DatabaseManager(db_url="sqlite:///:memory:")
    service = AgentChatSessionService(db)
    session_id = "edit-guard-session"
    user_id = db.save_conversation_message(session_id, "user", "question")
    assistant_id = db.save_conversation_message(session_id, "assistant", "answer")

    assert service.delete_messages_from_user_for_replacement(session_id, assistant_id) == []
    assert service.delete_messages_from_user_for_replacement("other-session", user_id) == []
    assert [int(message["id"]) for message in db.get_conversation_messages(session_id)] == [
        user_id,
        assistant_id,
    ]
