# -*- coding: utf-8 -*-
"""Tests for the server-side proactive inbox."""

from __future__ import annotations

import pytest
from sqlalchemy.exc import SQLAlchemyError

from src.services.proactive_inbox_service import ProactiveInboxService
from src.storage import DatabaseManager


class _FakeDb:
    def __init__(self, rows):
        self.rows = list(rows)
        self.read_ids = set()
        self.all_read = 0
        self.known_fund_codes = set()

    def get_known_fund_codes(self):
        return set(self.known_fund_codes)

    def list_proactive_messages(
        self,
        message_types,
        limit=100,
        offset=0,
        message_id=None,
        unread_only=False,
    ):
        rows = [row for row in self.rows if row["message_type"] in message_types]
        if message_id is not None:
            rows = [row for row in rows if row["id"] == message_id]
        if unread_only:
            rows = [row for row in rows if row.get("read_at") is None]
        return rows[offset:offset + limit]

    def count_unread_proactive_inbox(self, message_types):
        return sum(
            1 for row in self.rows
            if row["message_type"] in message_types and row.get("read_at") is None
        )

    def count_proactive_messages(
        self,
        message_types,
        *,
        message_id=None,
        unread_only=False,
    ):
        rows = [row for row in self.rows if row["message_type"] in message_types]
        if message_id is not None:
            rows = [row for row in rows if row["id"] == message_id]
        if unread_only:
            rows = [row for row in rows if row.get("read_at") is None]
        return len(rows)

    def get_proactive_inbox_counts(self, message_types):
        by_type = {message_type: {"total": 0, "unread": 0} for message_type in message_types}
        for row in self.rows:
            message_type = row["message_type"]
            if message_type not in by_type:
                continue
            by_type[message_type]["total"] += 1
            if row.get("read_at") is None:
                by_type[message_type]["unread"] += 1
        return {
            "total": sum(item["total"] for item in by_type.values()),
            "unread": sum(item["unread"] for item in by_type.values()),
            "by_type": by_type,
        }

    def mark_proactive_inbox_read(self, message_ids):
        self.read_ids.update(message_ids)
        return len(message_ids)

    def unmark_proactive_inbox_read(self, message_ids):
        self.read_ids.difference_update(message_ids)
        return len(message_ids)

    def mark_all_proactive_inbox_read(self, session_ids):
        self.all_read += 1
        return 3


def _rows():
    return [
        {
            "id": 1,
            "message_type": "event",
            "title": "长青科技（001324）跌破 MA20",
            "content": "## 长青科技（001324）跌破 MA20\n\n现价 18.51 < MA20 18.76。",
            "created_at": "2026-11-05T14:32:00+08:00",
            "read_at": None,
        },
        {
            "id": 2,
            "message_type": "daily_brief",
            "title": "助手日报 · 2026-11-05 15:30",
            "content": "# 助手日报 · 2026-11-05 15:30\n\n**一句话：** 持仓 0 只。",
            "created_at": "2026-11-05T15:30:00+08:00",
            "read_at": "2026-11-05T15:31:00+08:00",
        },
    ]


def test_list_serializes_and_filters_by_type():
    service = ProactiveInboxService(db=_FakeDb(_rows()))

    result = service.list(type="event")

    assert result["unread_count"] == 1
    assert len(result["items"]) == 1
    item = result["items"][0]
    assert item["type"] == "event"
    assert item["type_label"] == "事件"
    assert item["title"].startswith("长青科技")
    assert item["read"] is False
    assert "MA20" in item["preview"]


def test_unread_only_filters_read_items():
    service = ProactiveInboxService(db=_FakeDb(_rows()))

    result = service.list(unread_only=True)

    assert [item["id"] for item in result["items"]] == [1]


def test_mark_read_and_mark_all_delegate_to_storage():
    db = _FakeDb(_rows())
    service = ProactiveInboxService(db=db)

    assert service.mark_read([1, 2]) == 2
    assert db.read_ids == {1, 2}
    assert service.mark_all_read() == 3
    assert db.all_read == 1


def test_pagination_returns_has_more():
    rows = _rows()
    rows.append({
        "id": 3,
        "message_type": "opportunity",
        "title": "机会扫描",
        "content": "# 机会扫描\n\n候选 1。",
        "created_at": "2026-11-05T16:00:00+08:00",
        "read_at": None,
    })
    service = ProactiveInboxService(db=_FakeDb(rows))

    first = service.list(page=1, page_size=2)
    second = service.list(page=2, page_size=2)

    assert len(first["items"]) == 2
    assert first["has_more"] is True
    assert len(second["items"]) == 1
    assert second["has_more"] is False


def test_unread_only_filters_before_pagination():
    rows = [
        {
            "id": 3,
            "message_type": "event",
            "title": "已读 3",
            "content": "已读 3",
            "created_at": "2026-11-07T10:00:00+08:00",
            "read_at": "2026-11-07T10:01:00+08:00",
        },
        {
            "id": 2,
            "message_type": "event",
            "title": "已读 2",
            "content": "已读 2",
            "created_at": "2026-11-07T09:00:00+08:00",
            "read_at": "2026-11-07T09:01:00+08:00",
        },
        {
            "id": 1,
            "message_type": "event",
            "title": "更早的未读",
            "content": "更早的未读",
            "created_at": "2026-11-06T09:00:00+08:00",
            "read_at": None,
        },
    ]
    service = ProactiveInboxService(db=_FakeDb(rows))

    result = service.list(unread_only=True, page_size=1)

    assert [item["id"] for item in result["items"]] == [1]
    assert result["items"][0]["read"] is False


def test_list_filters_by_message_id_for_deep_links():
    service = ProactiveInboxService(db=_FakeDb(_rows()))

    result = service.list(message_id=2)

    assert [item["id"] for item in result["items"]] == [2]
    assert result["items"][0]["type"] == "daily_brief"


def test_unknown_type_falls_back_to_all_items():
    service = ProactiveInboxService(db=_FakeDb(_rows()))

    result = service.list(type="unknown")

    assert len(result["items"]) == 2


def test_list_returns_summary_counts_and_filtered_total():
    rows = _rows()
    rows.append({
        "id": 3,
        "message_type": "opportunity",
        "title": "机会扫描 · 2026-11-05",
        "content": "# 机会扫描\n\n候选 1。",
        "created_at": "2026-11-05T16:00:00+08:00",
        "read_at": None,
    })
    service = ProactiveInboxService(db=_FakeDb(rows))

    result = service.list(type="event", page_size=1)

    assert result["total"] == 1
    assert result["counts"]["total"] == 3
    assert result["counts"]["unread"] == 2
    assert result["counts"]["by_type"]["event"] == {"total": 1, "unread": 1}
    assert result["counts"]["by_type"]["opportunity"] == {"total": 1, "unread": 1}
    assert result["counts"]["by_type"]["weekly"] == {"total": 0, "unread": 0}


def _row(message_id, message_type, title, content):
    return {
        "id": message_id,
        "message_type": message_type,
        "title": title,
        "content": content,
        "created_at": "2026-12-21T15:30:00+08:00",
        "read_at": None,
    }


def test_serialize_maps_explicit_fund_message_to_fund_code():
    rows = [
        _row(
            1,
            "event",
            "FUND:003096（FUND:003096）浮亏 -21.39%",
            "## FUND:003096（FUND:003096）浮亏 -21.39%",
        ),
    ]
    service = ProactiveInboxService(db=_FakeDb(rows))

    item = service.list()["items"][0]

    assert item["stock_code"] == "fund:003096"


def test_serialize_prefers_fund_in_content_over_industry_parens():
    rows = [
        _row(
            1,
            "scheduled",
            "每日持仓复盘与建议",
            "持仓中欧医疗健康混合C（FUND:003096）；同日昭衍新药（CXO）出现买入信号。",
        ),
    ]
    service = ProactiveInboxService(db=_FakeDb(rows))

    item = service.list()["items"][0]

    assert item["stock_code"] == "fund:003096"


def test_serialize_ignores_unrelated_paren_codes_in_generic_content():
    rows = [
        _row(
            1,
            "scheduled",
            "每日持仓复盘与建议",
            "同日昭衍新药（CXO）出现买入信号。",
        ),
    ]
    service = ProactiveInboxService(db=_FakeDb(rows))

    item = service.list()["items"][0]

    assert item["stock_code"] is None


def test_serialize_normalizes_exchange_prefixed_stock_title():
    rows = [
        _row(1, "event", "兴业银行（SH601166）跌破 MA20", "现价低于 MA20。"),
    ]
    service = ProactiveInboxService(db=_FakeDb(rows))

    item = service.list()["items"][0]

    assert item["stock_code"] == "601166"


def test_serialize_resolves_legacy_duplicate_code_fund_only_when_known():
    rows = [
        _row(1, "event", "003096（003096）浮亏 -21.56%", "持仓浮亏 -21.56%。"),
        _row(2, "event", "123456（123456）浮亏 -10.00%", "持仓浮亏 -10.00%。"),
    ]
    db = _FakeDb(rows)
    db.known_fund_codes = {"003096"}
    service = ProactiveInboxService(db=db)

    items = service.list()["items"]

    assert [item["stock_code"] for item in items] == ["fund:003096", None]


def test_serialize_still_extracts_first_candidate_from_opportunity_content():
    rows = [
        _row(
            1,
            "opportunity",
            "机会扫描 · 2026-12-21",
            "### 1. 美利云（000815） · 评分 70.4\n### 2. 拓邦股份（002139）",
        ),
    ]
    service = ProactiveInboxService(db=_FakeDb(rows))

    item = service.list()["items"][0]

    assert item["stock_code"] == "000815"


def _real_service(tmp_path):
    DatabaseManager.reset_instance()
    db = DatabaseManager(db_url=f"sqlite:///{tmp_path / 'inbox-chat.db'}")
    return db, ProactiveInboxService(db=db)


def test_open_chat_seeds_conversation_once_with_evidence_and_stock_context(tmp_path):
    db, service = _real_service(tmp_path)
    message_id = db.save_proactive_message(
        "event",
        "长青科技（001324）跌破 MA20",
        "## 长青科技（001324）跌破 MA20\n\n现价 18.51 < MA20 18.76。",
    )

    first = service.open_chat(message_id)

    session_id = f"proactive_chat:{message_id}"
    assert first["status"] == "ok"
    assert first["session_id"] == session_id
    assert first["created"] is True
    messages = db.get_conversation_messages(session_id)
    assert len(messages) == 1
    message = messages[0]
    assert message["role"] == "assistant"
    assert "主动提醒 · 事件" in message["content"]
    assert "长青科技（001324）跌破 MA20" in message["content"]
    assert message["metadata"]["proactive"] == {
        "message_id": message_id,
        "type": "event",
        "type_label": "事件",
        "title": "长青科技（001324）跌破 MA20",
        "created_at": message["metadata"]["proactive"]["created_at"],
    }
    assert message["metadata"]["evidence"]["tools"][0]["tool"] == "proactive_event"
    assert message["metadata"]["evidence"]["tools"][0]["display_name"] == "主动提醒 · 事件"
    meta = db.get_conversation_session_meta(session_id)
    assert meta["custom_title"] == "主动提醒 · 长青科技（001324）跌破 MA20"
    assert meta["active_stock_code"] == "001324"
    assert any(session["session_id"] == session_id for session in db.get_chat_sessions(limit=10))

    db.update_conversation_session_title(session_id, "用户自定义标题")
    db.set_conversation_session_active_stock(session_id, "600519", "贵州茅台")
    second = service.open_chat(message_id)

    assert second["created"] is False
    assert second["session_id"] == session_id
    assert len(db.get_conversation_messages(session_id)) == 1
    assert len(db.get_conversation_message_metadata_map(session_id)) == 1
    meta = db.get_conversation_session_meta(session_id)
    assert meta["custom_title"] == "用户自定义标题"
    assert meta["active_stock_code"] == "600519"
    assert meta["active_stock_name"] == "贵州茅台"


def test_open_chat_leaves_active_stock_empty_when_no_symbol_is_found(tmp_path):
    db, service = _real_service(tmp_path)
    message_id = db.save_proactive_message(
        "daily_brief",
        "助手日报 · 2026-11-05 15:30",
        "# 助手日报 · 2026-11-05 15:30\n\n**一句话：** 持仓 0 只。",
    )
    session_id = f"proactive_chat:{message_id}"

    result = service.open_chat(message_id)

    assert result["created"] is True
    meta = db.get_conversation_session_meta(session_id)
    assert meta["custom_title"] == "主动提醒 · 助手日报 · 2026-11-05 15:30"
    assert meta["active_stock_code"] is None
    assert meta["active_stock_name"] is None


def test_open_chat_rolls_back_message_metadata_and_session_meta_on_failure(tmp_path):
    db, service = _real_service(tmp_path)
    message_id = db.save_proactive_message(
        "event",
        "长青科技（001324）跌破 MA20",
        "## 长青科技（001324）跌破 MA20\n\n现价 18.51 < MA20 18.76。",
    )
    session_id = f"proactive_chat:{message_id}"
    with db._engine.begin() as connection:
        connection.exec_driver_sql(
            "CREATE TRIGGER fail_session_meta_insert "
            "BEFORE INSERT ON conversation_session_meta "
            "BEGIN SELECT RAISE(ABORT, 'session meta write failed'); END"
        )

    with pytest.raises(SQLAlchemyError):
        service.open_chat(message_id)

    assert db.get_conversation_messages(session_id) == []
    assert db.get_conversation_message_metadata_map(session_id) == {}
    assert db.get_conversation_session_meta(session_id) == {
        "active_stock_code": None,
        "active_stock_name": None,
        "custom_title": None,
        "pinned": False,
    }
    assert db.get_chat_sessions(limit=10) == []


def test_open_chat_rejects_unknown_inbox_message(tmp_path):
    _, service = _real_service(tmp_path)

    with pytest.raises(KeyError):
        service.open_chat(999999)
