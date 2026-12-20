# -*- coding: utf-8 -*-
"""Golden Ask-stock regression set for deterministic intent routing and tool policy."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from src.agent.chat_intent_router import (
    allowed_tool_names_for_intent,
    classify_chat_intent,
    route_chat_intent,
)

GOLDEN_PATH = Path(__file__).parent / "fixtures" / "agent_golden_questions.json"
GOLDEN_CASES = json.loads(GOLDEN_PATH.read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", GOLDEN_CASES, ids=[case["id"] for case in GOLDEN_CASES])
def test_golden_ask_stock_question(case: dict) -> None:
    question = case["question"]
    context = case.get("context")

    intent = classify_chat_intent(question, context)
    allowed = allowed_tool_names_for_intent(intent, question)

    assert intent == case["intent"], f"intent drift for {question!r}"
    assert route_chat_intent(question, context, agent_arch="multi") == case["route"]
    if "exact_tools" in case:
        assert allowed is not None
        assert list(allowed) == case["exact_tools"]
    if "must_have_tools" in case:
        assert allowed is not None, "expected an explicit tool subset"
        missing = [name for name in case["must_have_tools"] if name not in allowed]
        assert not missing, f"missing expected tools for {question!r}: {missing}"
    if "must_not_have_tools" in case:
        assert allowed is not None
        leaked = [name for name in case["must_not_have_tools"] if name in allowed]
        assert not leaked, f"unexpected tools for {question!r}: {leaked}"
