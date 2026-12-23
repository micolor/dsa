# -*- coding: utf-8 -*-
"""Server-side proactive inbox built on the proactive chat sessions."""

from __future__ import annotations

import re
from datetime import datetime
from typing import Any, Dict, List, Optional

from src.storage import DatabaseManager

INBOX_MESSAGE_TYPES = {
    "daily_brief": "日报",
    "event": "事件",
    "weekly": "周复盘",
    "opportunity": "机会",
    "scheduled": "定时任务",
    "monitor": "监控计划",
}
INBOX_TYPE_KEYS = tuple(INBOX_MESSAGE_TYPES)
INBOX_TYPE_ALIASES = {
    "daily_brief": "daily_brief",
    "brief": "daily_brief",
    "event": "event",
    "weekly": "weekly",
    "opportunity": "opportunity",
    "scheduled": "scheduled",
    "monitor": "monitor",
    "monitor_plan": "monitor",
}
_MARKDOWN_PREFIX_RE = re.compile(r"^[#>*\-\s]+")
_MARKDOWN_NOISE_RE = re.compile(r"[*_`>|#]+")
_WHITESPACE_RE = re.compile(r"\s+")
_FUND_CODE_RE = re.compile(r"(?<![A-Za-z])fund:\s*(\d{6})(?!\d)", re.IGNORECASE)
_STOCK_CODE_RE = re.compile(
    r"[（(]\s*("
    r"(?:SH|SZ|BJ)\d{6}"
    r"|\d{6}\.(?:SH|SZ|SS|BJ)"
    r"|HK\d{1,5}"
    r"|\d{1,5}\.HK"
    r"|\d{6}"
    r"|[A-Z]{1,5}(?:\.[A-Z]{1,3})?"
    r")\s*[）)]",
    re.IGNORECASE,
)
_DUPLICATE_NUMERIC_CODE_RE = re.compile(r"^\s*(\d{6})\s*[（(]\s*\1\s*[）)]")
_MONITOR_TARGET_RE = re.compile(
    r"代码\s*[:：]?\s*((?:SH|SZ|BJ)?\d{6}|HK\d{1,5}|[A-Za-z]{1,5}(?:\.[A-Za-z]{1,3})?)"
)


def _normalize_extracted_stock_code(raw: str) -> Optional[str]:
    from src.services.watchlist_service import validate_and_normalize_stock_code

    try:
        return validate_and_normalize_stock_code(raw)
    except ValueError:
        return None


def _clean_text(value: str) -> str:
    text = _MARKDOWN_NOISE_RE.sub(" ", value or "")
    return _WHITESPACE_RE.sub(" ", text).strip()


def _first_line(content: str) -> str:
    for line in (content or "").splitlines():
        cleaned = _MARKDOWN_PREFIX_RE.sub("", line).strip()
        if cleaned:
            return cleaned
    return ""


class ProactiveInboxService:
    def __init__(self, db: Optional[DatabaseManager] = None) -> None:
        self.db = db or DatabaseManager.get_instance()
        self._known_fund_codes_cache: Optional[set[str]] = None

    def list(
        self,
        *,
        type: Optional[str] = None,
        unread_only: bool = False,
        page: int = 1,
        page_size: int = 50,
        message_id: Optional[int] = None,
    ) -> Dict[str, Any]:
        normalized_type = self._normalize_type(type)
        message_types = [
            message_type
            for message_type in INBOX_MESSAGE_TYPES
            if normalized_type is None or message_type == normalized_type
        ]
        safe_page = max(1, int(page))
        safe_size = max(1, min(int(page_size), 100))
        offset = (safe_page - 1) * safe_size
        rows = self.db.list_proactive_messages(
            message_types,
            limit=safe_size + 1,
            offset=offset,
            message_id=message_id,
            unread_only=unread_only,
        )
        has_more = len(rows) > safe_size
        items = [self._serialize(row) for row in rows[:safe_size]]
        return {
            "items": items,
            "unread_count": self.unread_count(),
            "total": self._count_messages(
                message_types,
                message_id=message_id,
                unread_only=unread_only,
            ),
            "counts": self._inbox_counts(),
            "page": safe_page,
            "page_size": safe_size,
            "has_more": has_more,
        }

    def _count_messages(
        self,
        message_types: List[str],
        *,
        message_id: Optional[int] = None,
        unread_only: bool = False,
    ) -> int:
        counter = getattr(self.db, "count_proactive_messages", None)
        if callable(counter):
            return int(counter(
                message_types,
                message_id=message_id,
                unread_only=unread_only,
            ))
        rows = self.db.list_proactive_messages(
            message_types,
            limit=100000,
            offset=0,
            message_id=message_id,
            unread_only=unread_only,
        )
        return len(rows)

    def _inbox_counts(self) -> Dict[str, Any]:
        getter = getattr(self.db, "get_proactive_inbox_counts", None)
        if callable(getter):
            counts = getter(list(INBOX_TYPE_KEYS))
            return {
                "total": int(counts.get("total", 0)),
                "unread": int(counts.get("unread", 0)),
                "by_type": counts.get("by_type", {}),
            }
        rows = self.db.list_proactive_messages(list(INBOX_TYPE_KEYS), limit=100000, offset=0)
        by_type = {message_type: {"total": 0, "unread": 0} for message_type in INBOX_TYPE_KEYS}
        total = 0
        unread = 0
        for row in rows:
            message_type = str(row.get("message_type") or "")
            if message_type not in by_type:
                continue
            by_type[message_type]["total"] += 1
            total += 1
            if row.get("read_at") is None:
                by_type[message_type]["unread"] += 1
                unread += 1
        return {"total": total, "unread": unread, "by_type": by_type}

    def unread_count(self) -> int:
        """Badge-only count without loading any message bodies."""
        return int(self.db.count_unread_proactive_inbox(list(INBOX_TYPE_KEYS)))

    def mark_read(self, message_ids: List[int]) -> int:
        return self.db.mark_proactive_inbox_read(message_ids)

    def mark_unread(self, message_ids: List[int]) -> int:
        return self.db.unmark_proactive_inbox_read(message_ids)

    def mark_all_read(self) -> int:
        return self.db.mark_all_proactive_inbox_read(list(INBOX_TYPE_KEYS))

    @staticmethod
    def _normalize_type(value: Optional[str]) -> Optional[str]:
        if not value:
            return None
        return INBOX_TYPE_ALIASES.get(str(value).strip().lower())

    def open_chat(self, message_id: int) -> Dict[str, Any]:
        """Create or reuse an Ask-stock conversation seeded with one proactive message.

        Inbox messages stay in ``proactive_messages`` as the source of truth; opening a
        conversation copies the message once into normal conversation history so the
        user can keep asking questions with the full proactive context in scope.
        """
        try:
            normalized_id = int(message_id)
        except (TypeError, ValueError) as exc:
            raise KeyError(message_id) from exc
        if normalized_id <= 0:
            raise KeyError(message_id)
        rows = self.db.list_proactive_messages(
            list(INBOX_TYPE_KEYS),
            limit=1,
            offset=0,
            message_id=normalized_id,
        )
        if not rows:
            raise KeyError(message_id)

        row = rows[0]
        message_type = str(row.get("message_type") or "unknown")
        label = INBOX_MESSAGE_TYPES.get(message_type, "提醒")
        content = str(row.get("content") or "")
        title = str(row.get("title") or "").strip() or _clean_text(_first_line(content)) or label
        created_at = str(row.get("created_at") or "").strip()
        session_id = f"proactive_chat:{normalized_id}"

        existing_messages = self.db.get_conversation_messages(session_id, limit=1)
        if existing_messages:
            return {
                "status": "ok",
                "session_id": session_id,
                "message_id": normalized_id,
                "created": False,
            }

        conversation_message_id = self.db.save_conversation_message(
            session_id,
            "assistant",
            f"> 主动提醒 · {label}\n\n{content}",
        )
        generated_at = created_at or datetime.now().isoformat()
        metadata = {
            "proactive": {
                "message_id": normalized_id,
                "type": message_type,
                "type_label": label,
                "title": title[:120],
                "created_at": created_at or None,
            },
            "evidence": {
                "generated_at": generated_at,
                "tools": [
                    {
                        "step": 1,
                        "tool": f"proactive_{message_type}",
                        "display_name": f"主动提醒 · {label}",
                        "arguments": f"message_id={normalized_id}",
                        "success": True,
                        "duration": 0,
                        "cached": False,
                        "timestamp": generated_at,
                    }
                ],
                "data_gaps": [],
            },
        }
        self.db.save_conversation_message_metadata(
            session_id,
            conversation_message_id,
            metadata,
        )
        self.db.update_conversation_session_title(session_id, f"主动提醒 · {title}"[:120])
        symbol = self._extract_symbol(row, title, content)
        if symbol:
            self.db.set_conversation_session_active_stock(session_id, symbol)
        return {
            "status": "ok",
            "session_id": session_id,
            "message_id": normalized_id,
            "created": True,
            "conversation_message_id": conversation_message_id,
        }

    def _known_fund_codes(self) -> set[str]:
        if self._known_fund_codes_cache is not None:
            return self._known_fund_codes_cache
        getter = getattr(self.db, "get_known_fund_codes", None)
        if not callable(getter):
            self._known_fund_codes_cache = set()
            return self._known_fund_codes_cache
        try:
            raw_codes = getter() or []
            self._known_fund_codes_cache = {
                str(code).strip()
                for code in raw_codes
                if str(code).strip().isdigit()
            }
        except Exception:
            self._known_fund_codes_cache = set()
        return self._known_fund_codes_cache

    def _extract_symbol(self, row: Dict[str, Any], title: str, content: str) -> Optional[str]:
        fund_match = _FUND_CODE_RE.search(title)
        if fund_match:
            return f"fund:{fund_match.group(1)}"
        duplicate_match = _DUPLICATE_NUMERIC_CODE_RE.match(title)
        if duplicate_match:
            # Legacy fund event titles lacked the FUND: prefix and used the
            # code as the display name; only resolve them when the code is a
            # known fund, otherwise leave the action out instead of guessing.
            digits = duplicate_match.group(1)
            return f"fund:{digits}" if digits in self._known_fund_codes() else None
        stock_match = _STOCK_CODE_RE.search(title)
        if stock_match:
            return _normalize_extracted_stock_code(stock_match.group(1))
        fund_match = _FUND_CODE_RE.search(content)
        if fund_match:
            return f"fund:{fund_match.group(1)}"
        if str(row.get("message_type") or "") == "opportunity":
            stock_match = _STOCK_CODE_RE.search(content)
            if stock_match:
                return _normalize_extracted_stock_code(stock_match.group(1))
        if str(row.get("message_type") or "") == "monitor":
            monitor_match = _MONITOR_TARGET_RE.search(content)
            if monitor_match:
                return _normalize_extracted_stock_code(monitor_match.group(1))
        return None

    def _serialize(self, row: Dict[str, Any]) -> Dict[str, Any]:
        message_type = str(row.get("message_type") or "unknown")
        label = INBOX_MESSAGE_TYPES.get(message_type, "提醒")
        content = str(row.get("content") or "")
        title = str(row.get("title") or "").strip() or _clean_text(_first_line(content)) or label
        preview = _clean_text(content)
        if len(preview) > 140:
            preview = f"{preview[:137]}..."
        return {
            "id": int(row.get("id") or 0),
            "session_id": "",
            "type": message_type,
            "type_label": label,
            "title": title[:120],
            "preview": preview,
            "content": content,
            "stock_code": self._extract_symbol(row, title, content),
            "created_at": row.get("created_at"),
            "read": bool(row.get("read_at")),
            "read_at": row.get("read_at"),
        }
