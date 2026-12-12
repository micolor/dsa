# -*- coding: utf-8 -*-
"""Regression tests for the badge-only inbox unread count."""

from __future__ import annotations

from unittest.mock import patch

from api.v1.endpoints import inbox as inbox_endpoints
from src.services.proactive_inbox_service import INBOX_TYPE_KEYS, ProactiveInboxService


class _FakeDb:
    def __init__(self, count: int = 7) -> None:
        self.count = count
        self.requested_types = None

    def count_unread_proactive_inbox(self, types):
        self.requested_types = list(types)
        return self.count


def test_service_unread_count_reads_all_inbox_types() -> None:
    db = _FakeDb(7)

    assert ProactiveInboxService(db=db).unread_count() == 7
    assert tuple(db.requested_types) == INBOX_TYPE_KEYS


def test_unread_count_endpoint_returns_count_only() -> None:
    class _FakeService:
        def unread_count(self) -> int:
            return 5

    with patch.object(inbox_endpoints, "ProactiveInboxService", _FakeService):
        assert inbox_endpoints.get_inbox_unread_count() == {
            "status": "ok",
            "unread_count": 5,
        }
