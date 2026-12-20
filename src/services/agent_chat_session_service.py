# -*- coding: utf-8 -*-
"""Agent Chat session state service."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, List, Optional

from src.agent.factory import normalize_requested_skill_ids
from src.storage import DatabaseManager


@dataclass(frozen=True)
class ChatSkillSelection:
    """Effective Skill ids and the optional state update for one chat turn."""

    effective_skill_ids: Optional[List[str]]
    selected_skill_ids_update: Optional[List[str]]


@dataclass(frozen=True)
class ChatSessionDetail:
    """Visible messages and the persisted Skill selection for one session."""

    messages: List[Dict[str, Any]]
    selected_skill_ids: Optional[List[str]]
    active_stock: Optional[Dict[str, str]] = None


class AgentChatSessionService:
    """Coordinate Agent Chat session state without exposing storage to HTTP handlers."""

    def __init__(self, db_manager: Optional[DatabaseManager] = None):
        self.db = db_manager or DatabaseManager.get_instance()

    def resolve_skill_selection(
        self,
        config,
        session_id: str,
        requested_skill_ids: Optional[List[str]],
    ) -> ChatSkillSelection:
        if requested_skill_ids is None:
            return ChatSkillSelection(
                effective_skill_ids=(
                    self.db.get_conversation_session_selected_skill_ids(session_id)
                ),
                selected_skill_ids_update=None,
            )
        if not requested_skill_ids:
            return ChatSkillSelection(
                effective_skill_ids=[],
                selected_skill_ids_update=[],
            )

        normalized = normalize_requested_skill_ids(config, requested_skill_ids)
        if not normalized:
            return ChatSkillSelection(
                effective_skill_ids=(
                    self.db.get_conversation_session_selected_skill_ids(session_id)
                ),
                selected_skill_ids_update=None,
            )
        return ChatSkillSelection(
            effective_skill_ids=normalized,
            selected_skill_ids_update=normalized,
        )

    def list_sessions(
        self,
        limit: int,
        user_id: Optional[str],
        query: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        return self.db.get_chat_sessions(
            limit=limit,
            session_prefix=user_id,
            extra_session_ids=[user_id] if user_id else None,
            query=query,
        )

    def get_session_detail(
        self,
        session_id: str,
        limit: int,
        anchor_message_id: Optional[int] = None,
    ) -> ChatSessionDetail:
        messages = self.db.get_conversation_messages(
            session_id,
            limit=limit,
            anchor_message_id=anchor_message_id,
        )
        selected_skill_ids = self.db.get_conversation_session_selected_skill_ids(session_id)
        meta = self.db.get_conversation_session_meta(session_id)
        active_stock: Optional[Dict[str, str]] = None
        stock_code = meta.get("active_stock_code")
        if stock_code:
            active_stock = {
                "stock_code": str(stock_code),
                "stock_name": str(meta.get("active_stock_name") or ""),
            }

        return ChatSessionDetail(
            messages=messages,
            selected_skill_ids=selected_skill_ids,
            active_stock=active_stock,
        )

    def save_message_metadata(
        self,
        session_id: str,
        message_id: int,
        metadata: Dict[str, Any],
    ) -> None:
        self.db.save_conversation_message_metadata(session_id, message_id, metadata)

    def record_active_stock(
        self,
        session_id: str,
        context: Optional[Dict[str, Any]],
    ) -> None:
        if not isinstance(context, dict):
            return
        raw_code = context.get("stock_code")
        if raw_code is None:
            return
        stock_code = str(raw_code).strip()[:40]
        if not stock_code:
            return
        raw_name = context.get("stock_name")
        stock_name = str(raw_name).strip()[:120] if raw_name is not None else None
        if not stock_name:
            stock_name = None
        self.db.set_conversation_session_active_stock(
            session_id,
            stock_code,
            stock_name,
        )

    def update_session(
        self,
        session_id: str,
        *,
        title_provided: bool = False,
        title: Optional[str] = None,
        pinned_provided: bool = False,
        pinned: Optional[bool] = None,
    ) -> Dict[str, Any]:
        if title_provided:
            self.db.update_conversation_session_title(session_id, title)
        if pinned_provided:
            self.db.set_conversation_session_pinned(session_id, bool(pinned))
        return self.db.get_conversation_session_meta(session_id)

    def delete_turn_for_replacement(
        self,
        session_id: str,
        assistant_message_id: int,
    ) -> List[int]:
        """Remove the previous user/assistant pair before retry or regeneration."""
        return self.db.delete_conversation_turn(session_id, assistant_message_id)

    def delete_messages_from_user_for_replacement(
        self,
        session_id: str,
        user_message_id: int,
    ) -> List[int]:
        """Remove an edited user message and everything after it before resending."""
        return self.db.delete_conversation_messages_from(session_id, user_message_id)

    def delete_session(self, session_id: str) -> int:
        return self.db.delete_conversation_session(session_id)
