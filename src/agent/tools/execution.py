# -*- coding: utf-8 -*-
"""Shared agent-tool execution helpers.

This module is intentionally runtime-neutral.  It contains the existing
runner semantics that later Tool Surface / AgentBackend adapters can reuse
without importing the full ReAct loop.
"""

from __future__ import annotations

import contextvars
import json
import logging
import re
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Dict, Iterable, List, Optional

from src.agent.tools.registry import ToolRegistry

logger = logging.getLogger(__name__)

_SUMMARY_LIMIT = 500
DEFAULT_TOOL_RESULT_MAX_BYTES = 16000
TOOL_RESULT_TRUNCATION_HINT = (
    "工具结果过大，已截断；请缩小查询范围、降低 limit 参数或增加过滤条件后重新查询。"
)
_SHORT_TRUNCATION_HINT = "结果过大已截断，请缩小查询范围或降低 limit 后重试。"
_ASCII_TRUNCATION_HINT = "Result too large and truncated; narrow the query, reduce limit, or add filters."
_TOKEN_PATTERN = re.compile(
    r"(?i)\b(?:sk|pk|ghp|gho|github_pat|xox[baprs]?|bearer)[-_a-z0-9]{12,}\b"
)
_AUTH_PATTERN = re.compile(
    r"(?i)\b((?:proxy[-_]?authorization|authorization)\s*[:=]\s*)"
    r"[^\s,;\"']+(?:\s+[^\s,;\"']+)?"
)
_URL_CREDENTIAL_PATTERN = re.compile(r"([a-z][a-z0-9+.-]*://)([^/\s:@]+):([^/\s@]+)@", re.IGNORECASE)
_HEADER_SECRET_PATTERN = re.compile(r"(?i)\b(api[-_]?key|token|secret|cookie|set-cookie)\b\s*[:=]\s*[^\s,;]+")
_QUOTED_SECRET_FIELD_PATTERN = re.compile(
    r"(?i)([\"']?(?:authorization|proxy-authorization|api[-_]?key|x-api-key|token|access[-_]?token|"
    r"refresh[-_]?token|secret|client[-_]?secret|password|passwd|cookie|set-cookie)[\"']?\s*[:=]\s*)([\"']).*?(\2)"
)
_HOME_PATH_PATTERN = re.compile(r"(/Users/[^/\s]+|/home/[^/\s]+)(/[^\s,;]*)?")
_SECRET_KEY_NAMES = {
    "authorization",
    "proxy_authorization",
    "api_key",
    "apikey",
    "x_api_key",
    "token",
    "access_token",
    "refresh_token",
    "secret",
    "client_secret",
    "password",
    "passwd",
    "cookie",
    "set_cookie",
}
_SECRET_KEY_MARKERS = ("api_key", "apikey", "token", "secret", "password", "passwd", "cookie")


@dataclass
class ToolAccessContext:
    """Execution context for Tool Surface calls."""

    stock_scope: Any = None
    market: Optional[str] = None
    time_range: Optional[dict] = None
    data_sources: Optional[List[str]] = None
    backend: Optional[str] = None
    session_id: Optional[str] = None
    timeout_seconds: Optional[float] = None
    deadline: Optional[float] = None
    cancel_event: Optional[threading.Event] = None
    max_result_bytes: Optional[int] = None
    redact_result: bool = False
    audit_context: Dict[str, Any] = field(default_factory=dict)


class ToolExecutionCancelled(Exception):
    """Raised at a cooperative checkpoint after the caller cancels a tool."""


class ToolExecutionDeadlineExceeded(Exception):
    """Raised at a cooperative checkpoint after the tool deadline expires."""


_ACTIVE_TOOL_CONTEXT: contextvars.ContextVar[Optional[ToolAccessContext]] = contextvars.ContextVar(
    "active_tool_access_context",
    default=None,
)


def bind_tool_execution_context(context: ToolAccessContext) -> contextvars.Token:
    """Bind one Tool Surface execution context for runtime-neutral handlers."""
    return _ACTIVE_TOOL_CONTEXT.set(context)


def reset_tool_execution_context(token: contextvars.Token) -> None:
    """Restore the previous Tool Surface execution context."""
    _ACTIVE_TOOL_CONTEXT.reset(token)


def check_tool_execution() -> None:
    """Stop at a safe handler boundary when cancellation or deadline is reached."""
    context = _ACTIVE_TOOL_CONTEXT.get()
    if context is None:
        return
    if context.cancel_event is not None and context.cancel_event.is_set():
        raise ToolExecutionCancelled("Tool execution was cancelled")
    if context.deadline is not None and time.monotonic() >= context.deadline:
        raise ToolExecutionDeadlineExceeded("Tool execution deadline was exceeded")


def serialize_tool_result(result: Any) -> str:
    """Serialize a tool result to a JSON string consumable by an LLM."""
    if result is None:
        return json.dumps({"result": None})
    if isinstance(result, str):
        return result
    if isinstance(result, (dict, list)):
        try:
            return json.dumps(result, ensure_ascii=False, default=str)
        except (TypeError, ValueError):
            return str(result)
    if hasattr(result, "__dict__"):
        try:
            d = {k: v for k, v in result.__dict__.items() if not k.startswith("_")}
            return json.dumps(d, ensure_ascii=False, default=str)
        except (TypeError, ValueError):
            return str(result)
    return str(result)


def _decode_utf8_prefix(raw: bytes, max_bytes: int) -> str:
    """Decode at most ``max_bytes`` bytes from ``raw`` without splitting characters."""
    if max_bytes <= 0 or not raw:
        return ""
    if len(raw) <= max_bytes:
        return raw.decode("utf-8", errors="ignore")
    return raw[:max_bytes].decode("utf-8", errors="ignore")


def _json_byte_length(text: str) -> int:
    return len(text.encode("utf-8"))


def _dump_truncation_envelope(envelope: Dict[str, Any]) -> str:
    return json.dumps(envelope, ensure_ascii=False, separators=(",", ":"), default=str)


def _summarize_json_fields(payload: Any, *, max_items: int = 100) -> Any:
    if isinstance(payload, list):
        return {"type": "array", "length": len(payload)}
    if isinstance(payload, dict):
        keys = list(payload.keys())
        if max_items <= 0:
            return [f"...({len(keys)} keys)"] if keys else []
        if len(keys) <= max_items:
            return keys
        return keys[:max_items] + [f"...(+{len(keys) - max_items} more)"]
    return []


def _build_json_truncation_envelope(
    payload: Any,
    raw_text: bytes,
    original_bytes: int,
    max_bytes: int,
) -> str:
    """Build a valid JSON truncation envelope that fits within ``max_bytes``."""
    configs: List[tuple[Any, str]] = []
    seen: set[tuple[str, str]] = set()
    for hint in (TOOL_RESULT_TRUNCATION_HINT, _SHORT_TRUNCATION_HINT, _ASCII_TRUNCATION_HINT, ""):
        for max_items in (100, 20, 5, 1, 0):
            fields = _summarize_json_fields(payload, max_items=max_items)
            config_key = (
                json.dumps(fields, ensure_ascii=False, sort_keys=True, default=str),
                hint,
            )
            if config_key in seen:
                continue
            seen.add(config_key)
            configs.append((fields, hint))

    for fields, hint in configs:
        envelope = {
            "_truncated": True,
            "_original_bytes": original_bytes,
            "_max_bytes": max_bytes,
            "_fields": fields,
            "_preview": "",
            "_hint": hint,
        }
        base_text = _dump_truncation_envelope(envelope)
        base_size = _json_byte_length(base_text)
        if base_size > max_bytes:
            continue

        # Binary search the largest UTF-8-safe preview prefix that still fits.
        low = 0
        high = max_bytes - base_size
        best_text = base_text
        while low <= high:
            mid = (low + high) // 2
            envelope["_preview"] = _decode_utf8_prefix(raw_text, mid)
            candidate = _dump_truncation_envelope(envelope)
            if _json_byte_length(candidate) <= max_bytes:
                best_text = candidate
                low = mid + 1
            else:
                high = mid - 1
        return best_text

    # Very small cap: degrade gracefully while keeping output valid UTF-8 and within cap.
    for core in (
        {
            "_truncated": True,
            "_original_bytes": original_bytes,
            "_max_bytes": max_bytes,
            "_hint": _ASCII_TRUNCATION_HINT,
        },
        {"_truncated": True, "_original_bytes": original_bytes, "_max_bytes": max_bytes},
        {"_truncated": True},
    ):
        text = _dump_truncation_envelope(core)
        if _json_byte_length(text) <= max_bytes:
            return text
    return _decode_utf8_prefix(_dump_truncation_envelope({"_truncated": True}).encode("utf-8"), max_bytes)


def _truncate_raw_tool_result(raw: bytes, original_bytes: int, max_bytes: int) -> str:
    markers = [
        f"\n...[truncated: original_bytes={original_bytes}, max_bytes={max_bytes}; "
        f"{TOOL_RESULT_TRUNCATION_HINT}]",
        f"\n...[truncated original_bytes={original_bytes} max_bytes={max_bytes}]",
        "\n...<truncated>",
    ]
    for marker in markers:
        marker_bytes = _json_byte_length(marker)
        if marker_bytes <= max_bytes:
            prefix = _decode_utf8_prefix(raw, max_bytes - marker_bytes)
            return f"{prefix}{marker}"
    return _decode_utf8_prefix(markers[-1].lstrip("\n").encode("utf-8"), max_bytes)


def truncate_tool_result(
    result_text: str,
    max_bytes: int = DEFAULT_TOOL_RESULT_MAX_BYTES,
) -> str:
    """Cap a serialized tool result to at most ``max_bytes`` UTF-8 bytes.

    JSON object/array results are replaced by a valid JSON envelope carrying
    truncation metadata and a safe preview.  Raw text results keep a safe
    UTF-8 prefix followed by a truncation marker.  ``max_bytes <= 0`` disables
    truncation.
    """
    if not isinstance(result_text, str):
        result_text = serialize_tool_result(result_text)
    max_bytes = int(max_bytes)
    if max_bytes <= 0:
        return result_text

    raw = result_text.encode("utf-8")
    original_bytes = len(raw)
    if original_bytes <= max_bytes:
        return result_text

    stripped = result_text.lstrip()
    if stripped[:1] in ("{", "["):
        try:
            parsed = json.loads(result_text)
        except (TypeError, ValueError, json.JSONDecodeError):
            parsed = None
        if isinstance(parsed, (dict, list)):
            return _build_json_truncation_envelope(parsed, raw, original_bytes, max_bytes)

    return _truncate_raw_tool_result(raw, original_bytes, max_bytes)


def _normalize_tool_stock_code(value: Any) -> Any:
    """Canonicalize stock code arguments so equivalent HK variants share one cache key."""
    if not isinstance(value, str):
        return value

    text = value.strip().upper()
    if not text:
        return text

    if text.endswith(".HK"):
        base = text[:-3]
        if base.isdigit() and 1 <= len(base) <= 5:
            return f"HK{base.zfill(5)}"

    if text.startswith("HK"):
        base = text[2:]
        if base.isdigit() and 1 <= len(base) <= 5:
            return f"HK{base.zfill(5)}"

    if text.isdigit() and len(text) == 5:
        return f"HK{text}"

    try:
        from data_provider.base import canonical_stock_code, normalize_stock_code

        return canonical_stock_code(normalize_stock_code(text))
    except Exception:
        return text


def _build_tool_cache_key(tool_name: str, arguments: Dict[str, Any]) -> Optional[str]:
    """Build a stable cache key for tool calls with normalized stock-code arguments."""
    if not isinstance(arguments, dict):
        return None

    normalized_args: Dict[str, Any] = {}
    for key, value in arguments.items():
        if key == "stock_code":
            normalized_args[key] = _normalize_tool_stock_code(value)
        else:
            normalized_args[key] = value

    try:
        payload = json.dumps(normalized_args, ensure_ascii=False, sort_keys=True, default=str)
    except (TypeError, ValueError):
        return None
    return f"{tool_name}:{payload}"


def _is_non_retriable_tool_result(result: Any) -> bool:
    """Return True when a tool result explicitly tells the agent not to retry."""
    return (
        isinstance(result, dict)
        and bool(result.get("error"))
        and result.get("retriable") is False
    )


def _is_stock_scoped_tool(tool_registry: ToolRegistry, tool_name: str) -> bool:
    tool_def = tool_registry.resolve(tool_name)
    if tool_def is None:
        return False
    return any(param.name == "stock_code" for param in tool_def.parameters)


def _normalize_guard_stock_code(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    raw = value if isinstance(value, str) else str(value)
    normalized = _normalize_tool_stock_code(raw)
    return normalized if isinstance(normalized, str) else str(normalized)


def _iter_allowed_stock_codes(stock_scope: Any) -> Iterable[Any]:
    return getattr(stock_scope, "allowed_stock_codes", set()) or set()


def _guard_tool_stock_scope(
    tool_registry: ToolRegistry,
    tool_name: str,
    arguments: Dict[str, Any],
    stock_scope: Any,
) -> Optional[Dict[str, Any]]:
    if stock_scope is None or not isinstance(arguments, dict):
        return None
    if not _is_stock_scoped_tool(tool_registry, tool_name):
        return None
    if "stock_code" not in arguments:
        return None

    requested = _normalize_guard_stock_code(arguments.get("stock_code"))
    expected = _normalize_guard_stock_code(getattr(stock_scope, "expected_stock_code", ""))
    allowed = {
        normalized
        for code in _iter_allowed_stock_codes(stock_scope)
        for normalized in [_normalize_guard_stock_code(code)]
        if normalized
    }
    if requested and (requested == expected or requested in allowed):
        return None

    return {
        "error": "stock_scope_violation",
        "expected_stock_code": expected,
        "requested_stock_code": requested,
        "allowed_stock_codes": sorted(allowed),
        "retriable": False,
    }


def _normalize_secret_key(key: Any) -> str:
    return re.sub(r"[^a-z0-9]+", "_", str(key).strip().lower()).strip("_")


def _is_secret_key(key: Any) -> bool:
    normalized = _normalize_secret_key(key)
    if not normalized:
        return False
    if normalized in _SECRET_KEY_NAMES:
        return True
    return any(marker in normalized for marker in _SECRET_KEY_MARKERS)


def _redact_structured_secrets(value: Any, *, _depth: int = 0) -> Any:
    if _depth > 12:
        return "<redacted_depth_limit>"
    if isinstance(value, dict):
        redacted: Dict[Any, Any] = {}
        for key, item in value.items():
            if _is_secret_key(key):
                redacted[key] = "[REDACTED]"
            else:
                redacted[key] = _redact_structured_secrets(item, _depth=_depth + 1)
        return redacted
    if isinstance(value, list):
        return [_redact_structured_secrets(item, _depth=_depth + 1) for item in value]
    if isinstance(value, tuple):
        return [_redact_structured_secrets(item, _depth=_depth + 1) for item in value]
    return value


def _redact_json_string_if_possible(text: str) -> str:
    stripped = text.strip()
    if not stripped or stripped[0] not in "[{":
        return text
    try:
        parsed = json.loads(text)
    except (TypeError, ValueError, json.JSONDecodeError):
        return text
    try:
        return json.dumps(_redact_structured_secrets(parsed), ensure_ascii=False, default=str)
    except (TypeError, ValueError):
        return text


def redact_external_tool_result(result: Any) -> str:
    """Serialize and redact a ToolSurface result before external roundtrip."""
    if isinstance(result, (dict, list, tuple)):
        try:
            text = json.dumps(_redact_structured_secrets(result), ensure_ascii=False, default=str)
        except (TypeError, ValueError):
            text = serialize_tool_result(result)
    elif isinstance(result, str):
        text = _redact_json_string_if_possible(result)
    else:
        text = serialize_tool_result(result)
    return redact_diagnostic_value(text, limit=max(len(text), 1))


def execute_runner_tool_call(
    *,
    tool_call: Any,
    tool_registry: ToolRegistry,
    stock_scope: Any = None,
    non_retriable_tool_results: Optional[Dict[str, str]] = None,
    max_result_bytes: Optional[int] = None,
) -> tuple[Any, str, bool, float, bool, Optional[Dict[str, Any]]]:
    """Execute a single tool call using the legacy runner semantics.

    ``max_result_bytes`` caps the serialized result fed back to the LLM.
    ``None`` uses :data:`DEFAULT_TOOL_RESULT_MAX_BYTES`; values ``<= 0``
    disable truncation for backward-compatible raw callers.
    """
    effective_max_bytes = (
        DEFAULT_TOOL_RESULT_MAX_BYTES if max_result_bytes is None else int(max_result_bytes)
    )
    t0 = time.time()
    cache_key = _build_tool_cache_key(tool_call.name, tool_call.arguments)
    guard_result = _guard_tool_stock_scope(tool_registry, tool_call.name, tool_call.arguments, stock_scope)
    if guard_result is not None:
        dur = round(time.time() - t0, 2)
        result_str = truncate_tool_result(serialize_tool_result(guard_result), effective_max_bytes)
        if cache_key and non_retriable_tool_results is not None:
            non_retriable_tool_results[cache_key] = result_str
        logger.warning(
            "Tool '%s' blocked by stock scope: requested=%s expected=%s allowed=%s",
            tool_call.name,
            guard_result.get("requested_stock_code"),
            guard_result.get("expected_stock_code"),
            guard_result.get("allowed_stock_codes"),
        )
        return tool_call, result_str, False, dur, False, guard_result

    if cache_key and non_retriable_tool_results is not None and cache_key in non_retriable_tool_results:
        dur = round(time.time() - t0, 2)
        logger.info(
            "Tool '%s' skipped via non-retriable cache for arguments=%s",
            tool_call.name,
            tool_call.arguments,
        )
        cached_result = non_retriable_tool_results[cache_key]
        if effective_max_bytes > 0:
            cached_result = truncate_tool_result(cached_result, effective_max_bytes)
        return tool_call, cached_result, False, dur, True, None

    try:
        res = tool_registry.execute(tool_call.name, **tool_call.arguments)
        res_str = truncate_tool_result(serialize_tool_result(res), effective_max_bytes)
        ok = True
        if cache_key and non_retriable_tool_results is not None and _is_non_retriable_tool_result(res):
            non_retriable_tool_results[cache_key] = res_str
    except Exception as e:
        res_str = truncate_tool_result(json.dumps({"error": str(e)}), effective_max_bytes)
        ok = False
        logger.warning("Tool '%s' failed: %s", tool_call.name, e)
    dur = round(time.time() - t0, 2)
    return tool_call, res_str, ok, dur, False, None


def redact_diagnostic_value(value: Any, *, limit: int = _SUMMARY_LIMIT) -> str:
    """Return a redacted and truncated diagnostic preview."""
    try:
        if isinstance(value, str):
            text = _redact_json_string_if_possible(value)
        else:
            text = json.dumps(_redact_structured_secrets(value), ensure_ascii=False, default=str)
    except Exception:
        try:
            text = str(value)
        except Exception:
            text = "<unserializable>"

    text = _AUTH_PATTERN.sub(r"\1[REDACTED]", text)
    text = _URL_CREDENTIAL_PATTERN.sub(r"\1[REDACTED]@", text)
    text = _QUOTED_SECRET_FIELD_PATTERN.sub(lambda m: f"{m.group(1)}{m.group(2)}[REDACTED]{m.group(3)}", text)
    text = _HEADER_SECRET_PATTERN.sub(lambda m: f"{m.group(1)}=[REDACTED]", text)
    text = _TOKEN_PATTERN.sub("[REDACTED_TOKEN]", text)
    text = _HOME_PATH_PATTERN.sub(lambda m: f"{m.group(1).rsplit('/', 1)[0] if '/' in m.group(1) else m.group(1)}/[REDACTED_PATH]", text)
    if len(text) > limit:
        return f"{text[:limit]}...<truncated {len(text) - limit} chars>"
    return text


def build_tool_audit(
    *,
    tool_name: str,
    arguments: Any,
    result: Any = None,
    error_code: Optional[str] = None,
    duration: float = 0.0,
    context: Optional[ToolAccessContext] = None,
) -> Dict[str, Any]:
    """Build a redacted Tool Surface audit record."""
    ctx = context or ToolAccessContext()
    payload = {
        "tool_name": tool_name,
        "arguments_summary": redact_diagnostic_value(arguments),
        "duration": round(duration, 4),
        "result_summary": redact_diagnostic_value(result),
        "error_code": error_code,
        "backend": ctx.backend,
        "session_id": ctx.session_id,
    }
    if ctx.audit_context:
        payload["audit_context"] = redact_diagnostic_value(ctx.audit_context)
    return payload
