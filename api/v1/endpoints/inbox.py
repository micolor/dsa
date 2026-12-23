# -*- coding: utf-8 -*-
"""Server-side proactive inbox endpoints."""

from __future__ import annotations

from typing import Any, Dict, List, Optional

from fastapi import APIRouter
from pydantic import BaseModel

from api.v1.errors import api_error
from src.services.proactive_inbox_service import ProactiveInboxService

router = APIRouter()


class InboxReadRequest(BaseModel):
    message_ids: List[int] = []


@router.get("/unread-count")
def get_inbox_unread_count() -> Dict[str, Any]:
    """Lightweight badge endpoint: count only, no message bodies."""
    return {
        "status": "ok",
        "unread_count": ProactiveInboxService().unread_count(),
    }


@router.get("/messages")
def list_inbox_messages(
    type: Optional[str] = None,
    unread_only: bool = False,
    page: int = 1,
    page_size: int = 50,
    id: Optional[int] = None,
) -> Dict[str, Any]:
    return {"status": "ok", **ProactiveInboxService().list(
        type=type,
        unread_only=unread_only,
        page=page,
        page_size=page_size,
        message_id=id,
    )}


@router.post("/read")
def mark_inbox_read(request: InboxReadRequest) -> Dict[str, Any]:
    count = ProactiveInboxService().mark_read(request.message_ids)
    return {"status": "ok", "marked": count}


@router.post("/unread")
def mark_inbox_unread(request: InboxReadRequest) -> Dict[str, Any]:
    count = ProactiveInboxService().mark_unread(request.message_ids)
    return {"status": "ok", "marked": count}


@router.post("/read-all")
def mark_all_inbox_read() -> Dict[str, Any]:
    count = ProactiveInboxService().mark_all_read()
    return {"status": "ok", "marked": count}


@router.post("/messages/{message_id}/chat")
def continue_inbox_message_in_chat(message_id: int) -> Dict[str, Any]:
    """Create or reuse an Ask-stock conversation seeded with this proactive message."""
    try:
        return ProactiveInboxService().open_chat(message_id)
    except KeyError:
        raise api_error(404, "inbox_message_not_found", "站内消息不存在")
