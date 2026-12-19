# -*- coding: utf-8 -*-
"""Tests for agent tool-result truncation."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src.agent.tools.execution import (  # noqa: E402
    DEFAULT_TOOL_RESULT_MAX_BYTES,
    TOOL_RESULT_TRUNCATION_HINT,
    execute_runner_tool_call,
    serialize_tool_result,
    truncate_tool_result,
)
from src.agent.tools.registry import ToolDefinition, ToolRegistry  # noqa: E402


def _utf8_len(text: str) -> int:
    return len(text.encode("utf-8"))


def test_small_results_are_unchanged() -> None:
    raw_json = serialize_tool_result({"stock_code": "600519", "price": 1880.0})
    assert truncate_tool_result(raw_json, 1000) == raw_json

    raw_text = "plain tool output"
    assert truncate_tool_result(raw_text, 1000) == raw_text

    assert truncate_tool_result(raw_json, DEFAULT_TOOL_RESULT_MAX_BYTES) == raw_json


def test_large_json_object_truncated_to_valid_envelope() -> None:
    payload = {
        "stock_name": "贵州茅台",
        "rows": [{"date": "2026-01-01", "note": "数据" * 100} for _ in range(20)],
        "meta": {"source": "test"},
    }
    text = serialize_tool_result(payload)
    original = _utf8_len(text)
    cap = 1024

    result = truncate_tool_result(text, cap)

    assert _utf8_len(result) <= cap
    envelope = json.loads(result)
    assert envelope["_truncated"] is True
    assert envelope["_original_bytes"] == original
    assert envelope["_max_bytes"] == cap
    assert set(envelope["_fields"]) == {"stock_name", "rows", "meta"}
    assert envelope["_preview"].startswith('{"stock_name"')
    assert envelope["_hint"] == TOOL_RESULT_TRUNCATION_HINT
    assert "limit" in envelope["_hint"]


def test_large_json_array_truncated_with_length_info() -> None:
    payload = [{"id": index, "value": "x" * 50} for index in range(100)]
    text = serialize_tool_result(payload)
    original = _utf8_len(text)
    cap = 512

    result = truncate_tool_result(text, cap)

    assert _utf8_len(result) <= cap
    envelope = json.loads(result)
    assert envelope["_truncated"] is True
    assert envelope["_original_bytes"] == original
    assert envelope["_max_bytes"] == cap
    assert envelope["_fields"] == {"type": "array", "length": 100}
    assert envelope["_preview"].startswith("[")
    assert envelope["_hint"]


def test_large_raw_string_truncated_with_marker() -> None:
    text = "line of log output\n" * 200
    original = _utf8_len(text)
    cap = 1000

    result = truncate_tool_result(text, cap)

    assert _utf8_len(result) <= cap
    assert result.startswith("line of log output\n")
    assert "truncated" in result
    assert f"original_bytes={original}" in result
    assert f"max_bytes={cap}" in result
    assert TOOL_RESULT_TRUNCATION_HINT in result


def test_multibyte_chinese_boundaries_are_safe() -> None:
    for cap in (17, 18, 19, 31, 64, 100, 255, 512, 1000):
        raw_text = "汉字边界测试" * 500
        result = truncate_tool_result(raw_text, cap)
        assert "\ufffd" not in result
        assert _utf8_len(result) <= cap
        if cap >= 100:
            assert result.startswith("汉")

        payload = {"内容": "中文数据" * 500, "列表": ["条目" * 100 for _ in range(10)]}
        json_result = truncate_tool_result(serialize_tool_result(payload), cap)
        assert "\ufffd" not in json_result
        assert _utf8_len(json_result) <= cap
        assert json_result.encode("utf-8").decode("utf-8") == json_result


def test_tiny_caps_never_raise_or_exceed_cap() -> None:
    payload_text = serialize_tool_result({"id": 1, "blob": "x" * 5000})
    raw_text = "张" * 5000
    for cap in (1, 2, 5, 10, 18, 19, 20, 32, 64, 96, 128, 256, 512):
        for text in (payload_text, raw_text):
            result = truncate_tool_result(text, cap)
            assert _utf8_len(result) <= cap
            assert "\ufffd" not in result


def test_normal_cap_envelope_stays_within_cap() -> None:
    payload = {f"key_{index}": "值" * 200 for index in range(50)}
    text = serialize_tool_result(payload)
    for cap in (1000, 2000, DEFAULT_TOOL_RESULT_MAX_BYTES):
        result = truncate_tool_result(text, cap)
        assert _utf8_len(result) <= cap
        envelope = json.loads(result)
        assert envelope["_truncated"] is True
        assert envelope["_original_bytes"] == _utf8_len(text)
        assert envelope["_max_bytes"] == cap


def test_zero_and_negative_cap_disable_truncation() -> None:
    text = serialize_tool_result({"blob": "x" * 5000})
    assert truncate_tool_result(text, 0) == text
    assert truncate_tool_result(text, -1) == text


def _make_tool_call(name: str, arguments: dict | None = None) -> SimpleNamespace:
    return SimpleNamespace(id="call-1", name=name, arguments=arguments or {})


def test_execute_runner_tool_call_truncates_success_result() -> None:
    huge = {"rows": [{"id": i, "blob": "数据" * 300} for i in range(50)]}
    registry = ToolRegistry()
    registry.register(ToolDefinition(name="huge", description="Huge", parameters=[], handler=lambda: huge))

    _, result_str, ok, _, cached, guard_result = execute_runner_tool_call(
        tool_call=_make_tool_call("huge"),
        tool_registry=registry,
    )

    assert ok is True
    assert cached is False
    assert guard_result is None
    assert _utf8_len(result_str) <= DEFAULT_TOOL_RESULT_MAX_BYTES
    envelope = json.loads(result_str)
    assert envelope["_truncated"] is True
    assert envelope["_fields"] == ["rows"]

    _, small_str, ok, _, _, _ = execute_runner_tool_call(
        tool_call=_make_tool_call("huge"),
        tool_registry=registry,
        max_result_bytes=512,
    )
    assert ok is True
    assert _utf8_len(small_str) <= 512

    _, raw_str, ok, _, _, _ = execute_runner_tool_call(
        tool_call=_make_tool_call("huge"),
        tool_registry=registry,
        max_result_bytes=0,
    )
    assert ok is True
    assert raw_str == serialize_tool_result(huge)


def test_execute_runner_tool_call_caches_truncated_non_retriable_result() -> None:
    calls = {"count": 0}

    def handler():
        calls["count"] += 1
        return {
            "error": "boom",
            "retriable": False,
            "details": "详情" * 2000,
        }

    registry = ToolRegistry()
    registry.register(ToolDefinition(name="failing", description="Failing", parameters=[], handler=handler))
    cache: dict[str, str] = {}

    _, first_str, ok, _, cached, _ = execute_runner_tool_call(
        tool_call=_make_tool_call("failing"),
        tool_registry=registry,
        non_retriable_tool_results=cache,
        max_result_bytes=500,
    )
    assert ok is True
    assert cached is False
    assert _utf8_len(first_str) <= 500
    assert len(cache) == 1
    assert next(iter(cache.values())) == first_str

    _, second_str, ok, _, cached, _ = execute_runner_tool_call(
        tool_call=_make_tool_call("failing"),
        tool_registry=registry,
        non_retriable_tool_results=cache,
        max_result_bytes=500,
    )
    assert ok is False
    assert cached is True
    assert second_str == first_str
    assert calls["count"] == 1
