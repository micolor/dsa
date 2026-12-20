# -*- coding: utf-8 -*-
"""Stock-scope helpers for ask-stock follow-up chat turns."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Dict, Iterable, List, Optional, Set


SWITCH_CLEANUP_KEYS = {
    "stock_name",
    "previous_analysis_summary",
    "previous_strategy",
    "previous_price",
    "previous_change_pct",
    "realtime_quote",
    "daily_history",
    "chip_distribution",
    "trend_result",
    "news_context",
    "fundamental_context",
    "market_structure_context",
    "analysis_context_pack_summary",
    "market_phase_context",
}

_STRONG_COMPARE_PATTERN = re.compile(r"比较|对比|vs\b|和[^，。,.!?！？]{0,40}比", re.IGNORECASE)
_WEAK_COMPARE_HINT_PATTERN = re.compile(r"差异(?!化)|区别|不同|相比|对照|比一比")
_CHOICE_COMPARE_PATTERN = re.compile(r"哪个|哪只|哪一个|谁更|更值得|更适合|怎么选|选哪|二选一")
_LINKED_COMPARE_PATTERN = re.compile(
    r"(?:和|与|跟|同)(?P<body>[^，。,.!?！？]{0,40})(?:差异(?!化)|区别|不同|相比|对照|比一比)"
)
_SWITCH_PATTERN = re.compile(r"换成|改看|分析|看看|研究|诊断")
_LOWERCASE_TICKER_PATTERN = re.compile(r"(?<![a-zA-Z.])([a-z]{2,5}(?:\.[a-z]{1,2})?)(?![a-zA-Z0-9])")
_EXCHANGE_TOKEN_CANDIDATES = {"SH", "SZ", "BJ", "HK", "SS"}
_CONTEXTUAL_INDICATOR_TOKENS = {"MA"}
_INDICATOR_CONTEXT_PATTERN = re.compile(
    r"指标|均线|移动平均|排列|多头|空头|金叉|死叉|支撑|压力|MA\d|SMA|EMA",
    re.IGNORECASE,
)
_CJK_PATTERN = re.compile(r"[\u3400-\u9fff]")
_NAME_TERM_MAX_LENGTH = 64
_BARE_MESSAGE_PUNCTUATION_RE = re.compile(r"[\s,，。.!！?？、:：;；\"'“”‘’（）()\[\]【】]+")
_CN_MARKETS = {"cn", "bse", "bj", "sh", "sz"}
# 与问股常用判断词重叠的股票名称，前面带这些修饰词时不能当作个股（如 "更值得买"）。
_NAME_TERM_PREFIX_GUARDS = {
    "值得买": {"更", "最", "不", "很", "挺", "太", "还", "才", "谁", "哪", "个"},
}
# “AI” 同时是美股 C3.ai 的代码，但中文问股里更常见的是 “AI 建议 / AI 信号 /
# AI 选股” 等功能词。仅在后面紧跟这些功能词时忽略该 token，裸 “AI” 或
# “分析 AI” 仍按美股代码处理。
_NON_TICKER_AI_FOLLOW_RE = re.compile(
    r"^\s*(?:"
    r"建议|信号|推荐|选股|回测|研究|助手|复盘|判断|预测|摘要|功能|模块|页面|工具|策略"
    r"|分析(?:报告|结果|页面|模块|建议)?"
    r"|signals?|recommendations?|screening|backtests?|research|assistant|summary"
    r")",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class StockScope:
    """Runtime stock-scope contract for one chat turn."""

    expected_stock_code: str = ""
    allowed_stock_codes: Set[str] = field(default_factory=set)
    mode: str = "maintain"

    def as_log_payload(self) -> Dict[str, Any]:
        return {
            "expected_stock_code": self.expected_stock_code,
            "allowed_stock_codes": sorted(self.allowed_stock_codes),
            "mode": self.mode,
        }


@dataclass(frozen=True)
class StockReference:
    """A structured stock reference extracted from one chat message."""

    code: str
    name: str = ""
    source: str = "code"

    @property
    def stock_code(self) -> str:
        return self.code

    @property
    def stock_name(self) -> str:
        return self.name

    @property
    def display_name(self) -> str:
        return self.name

    @property
    def from_code(self) -> bool:
        return self.source == "code"

    @property
    def from_name(self) -> bool:
        return self.source == "name"


@dataclass(frozen=True)
class StockScopeResolution:
    """Result produced before a chat turn enters the agent loop."""

    effective_context: Dict[str, Any]
    stock_scope: Optional[StockScope]


def _normalize_stock_code(value: Any) -> str:
    """Normalize a code with the runner's canonical stock-code rules."""
    if not isinstance(value, str):
        return ""
    text = value.strip()
    if not text:
        return ""
    try:
        from src.agent.tools.execution import _normalize_tool_stock_code

        normalized = _normalize_tool_stock_code(text)
    except Exception:
        normalized = text.strip().upper()
    return normalized if isinstance(normalized, str) else str(normalized)


def _is_denied_candidate(candidate: str, text: str = "") -> bool:
    token = candidate.strip().upper()
    if token in _EXCHANGE_TOKEN_CANDIDATES:
        return True
    if token in _CONTEXTUAL_INDICATOR_TOKENS and _INDICATOR_CONTEXT_PATTERN.search(text or ""):
        return True
    try:
        from src.agent.orchestrator import _COMMON_WORDS

        return token in _COMMON_WORDS
    except Exception:
        return False


_BARE_FIVE_DIGITS_PATTERN = re.compile(r"^\d{5}$")



def _is_markerless_unpadded_hk_code(raw: str) -> bool:
    """无 hk/.HK 标记的裸 5 位数字，且不是零填充的规范写法。

    裸 5 位数字在中文里同时是价格、成交量、金额的常见写法（「成交量 12000 手」
    「目标价 25000」「市值 21000 亿」），只看数字无法与港股代码区分，而后者的规范
    写法是零填充的 `00700`/`01810`（`_normalize_tool_stock_code` 也正是补零到 5 位）。
    没有这道闸门时，上面三句话都会被判成切股到 `HK12000`/`HK25000`/`HK21000`，
    清空当前标的、`stock_name` 与全部按标的缓存的分析，再拿一个不存在的代码去查数
    据。非零填充的港股代码仍可用显式 `hk81200` / `81200.HK` 写法表达。
    """
    return bool(_BARE_FIVE_DIGITS_PATTERN.match(raw)) and not raw.startswith("0")


def _extract_code_matches(text: str) -> List[tuple[int, str]]:
    """Extract explicit stock codes together with their start offsets."""
    if not text:
        return []

    matches: List[tuple[int, str]] = []
    seen: Set[str] = set()

    def _add_match(start: int, raw: str, end: Optional[int] = None) -> None:
        if _is_markerless_unpadded_hk_code(raw):
            return
        normalized = _normalize_stock_code(raw)
        if not normalized or _is_denied_candidate(normalized, text):
            return
        if (
            normalized.upper() == "AI"
            and end is not None
            and _NON_TICKER_AI_FOLLOW_RE.search(text[end:])
        ):
            return
        if normalized in seen:
            return
        seen.add(normalized)
        matches.append((start, normalized))

    for pattern, flags in (
        (r"(?<![a-zA-Z])(?:SH|SZ|BJ)\d{6}(?!\d)", re.IGNORECASE),
        (r"(?<![a-zA-Z])hk\d{4,5}(?!\d)", re.IGNORECASE),
        (r"(?<![a-zA-Z])\d{1,5}\.HK(?![a-zA-Z])", re.IGNORECASE),
        (r"(?<!\d)(?:[03648]\d{5}|92\d{4})(?!\d)", 0),
        (r"(?<!\d)\d{5}(?!\d)", 0),
        (r"(?<![a-zA-Z.])([A-Z]{2,5}(?:\.[A-Z]{1,2})?)(?![a-zA-Z0-9])", 0),
    ):
        for match in re.finditer(pattern, text, flags):
            raw = match.group(1) if match.lastindex else match.group(0)
            start = match.start(1) if match.lastindex else match.start()
            end = match.end(1) if match.lastindex else match.end()
            _add_match(start, raw, end)

    if (
        _SWITCH_PATTERN.search(text)
        or _STRONG_COMPARE_PATTERN.search(text)
        or _WEAK_COMPARE_HINT_PATTERN.search(text)
        or _CHOICE_COMPARE_PATTERN.search(text)
    ):
        for match in _LOWERCASE_TICKER_PATTERN.finditer(text):
            _add_match(match.start(1), match.group(1), match.end(1))

    return matches


def extract_stock_codes(text: str) -> List[str]:
    """Extract all explicit stock-code candidates from free text."""
    return [code for _start, code in _extract_code_matches(text)]


def _get_mapping_fallback_maps() -> tuple[Dict[str, tuple[Any, ...]], Dict[str, str]]:
    """Lazily build the local STOCK_NAME_MAP name/alias fallback."""
    global _MAPPING_FALLBACK_LOOKUP_CACHE, _MAPPING_FALLBACK_DISPLAY_CACHE
    if _MAPPING_FALLBACK_LOOKUP_CACHE is not None and _MAPPING_FALLBACK_DISPLAY_CACHE is not None:
        return _MAPPING_FALLBACK_LOOKUP_CACHE, _MAPPING_FALLBACK_DISPLAY_CACHE

    from src.data.stock_index_loader import StockNameLookupEntry
    from src.data.stock_mapping import STOCK_NAME_MAP

    lookup: Dict[str, list[Any]] = {}
    display: Dict[str, str] = {}
    for raw_code, raw_name in STOCK_NAME_MAP.items():
        code_text = str(raw_code or "").strip().upper()
        name = str(raw_name or "").strip()
        normalized = _normalize_stock_code(code_text)
        if not code_text or not name or not normalized:
            continue
        if code_text.isdigit() and len(code_text) == 6:
            market = "cn"
        elif (code_text.isdigit() and len(code_text) == 5) or code_text.startswith("HK"):
            market = "hk"
        else:
            market = "us"
        entry = StockNameLookupEntry(
            canonical_code=code_text,
            display_code=code_text,
            name=name,
            aliases=(),
            market=market,
        )
        bucket = lookup.setdefault(name.casefold(), [])
        if entry not in bucket:
            bucket.append(entry)
        display.setdefault(normalized, name)

    _MAPPING_FALLBACK_LOOKUP_CACHE = {key: tuple(values) for key, values in lookup.items()}
    _MAPPING_FALLBACK_DISPLAY_CACHE = display
    return _MAPPING_FALLBACK_LOOKUP_CACHE, _MAPPING_FALLBACK_DISPLAY_CACHE


_MAPPING_FALLBACK_LOOKUP_CACHE: Optional[Dict[str, tuple[Any, ...]]] = None
_MAPPING_FALLBACK_DISPLAY_CACHE: Optional[Dict[str, str]] = None


def _get_index_name_lookup_map() -> Dict[str, tuple[Any, ...]]:
    try:
        from src.data import stock_index_loader

        return stock_index_loader.get_stock_name_lookup_map()
    except Exception:
        return {}


def _resolve_code_display_name(code: str) -> str:
    if not code:
        return ""
    try:
        from src.data import stock_index_loader

        name = stock_index_loader.get_index_stock_name(code)
        if name:
            return name
    except Exception:
        pass
    _lookup, display = _get_mapping_fallback_maps()
    return display.get(code, "")


def _is_eligible_name_term(term: str) -> bool:
    """Filter short/noisy name terms before matching them in free text."""
    text = str(term or "").strip()
    if len(text) < 2:
        return False
    if _CJK_PATTERN.search(text):
        return True
    if len(text) < 3 or not any(ch.isalpha() for ch in text):
        return False
    return not _is_denied_candidate(text.upper(), text)


def _entry_market(entry: Any) -> str:
    market = str(getattr(entry, "market", "") or "").strip().lower()
    if market in _CN_MARKETS:
        return "cn"
    if market:
        return market
    code = str(
        getattr(entry, "canonical_code", "") or getattr(entry, "display_code", "") or ""
    ).strip().upper()
    if "." in code:
        suffix = code.rsplit(".", 1)[1]
        if suffix in {"SH", "SZ", "SS", "BJ"}:
            return "cn"
        if suffix == "HK":
            return "hk"
        if suffix == "US":
            return "us"
    if code.isdigit() and len(code) == 6:
        return "cn"
    if (code.isdigit() and len(code) == 5) or (code.startswith("HK") and code[2:].isdigit()):
        return "hk"
    return "us"


def _resolve_name_candidates(entries: Iterable[Any], matched_term: str) -> Optional[StockReference]:
    """Resolve matched index entries into one stock, preferring CN listings."""
    by_code: Dict[str, tuple[str, str]] = {}
    for entry in entries:
        raw_code = getattr(entry, "canonical_code", "") or getattr(entry, "display_code", "")
        code = _normalize_stock_code(str(raw_code or ""))
        if not code or _is_denied_candidate(code, matched_term):
            continue
        name = str(getattr(entry, "name", "") or "").strip()
        market = _entry_market(entry)
        if code not in by_code:
            by_code[code] = (name, market)
            continue
        existing_name, existing_market = by_code[code]
        if not existing_name and name:
            existing_name = name
        if existing_market != "cn" and market == "cn":
            existing_market = market
        by_code[code] = (existing_name, existing_market)

    if not by_code:
        return None

    cn_codes = [code for code, (_name, market) in by_code.items() if market == "cn"]
    if len(cn_codes) == 1:
        chosen = cn_codes[0]
    elif len(cn_codes) > 1:
        return None
    elif len(by_code) == 1:
        chosen = next(iter(by_code))
    else:
        return None

    display_name, _market = by_code[chosen]
    return StockReference(code=chosen, name=display_name or matched_term, source="name")


def _is_latin_term_boundary_ok(text: str, start: int, end: int, term: str) -> bool:
    if _CJK_PATTERN.search(term):
        return True
    if start > 0 and text[start - 1].isascii() and text[start - 1].isalnum():
        return False
    if end < len(text) and text[end].isascii() and text[end].isalnum():
        return False
    return True


def _extract_name_matches(text: str) -> List[tuple[int, int, str, tuple[Any, ...]]]:
    """Find the longest non-overlapping stock name/alias matches in text."""
    lowered = (text or "").lower()
    if not lowered:
        return []

    index_map = _get_index_name_lookup_map()
    fallback_map, _display = _get_mapping_fallback_maps()
    max_len = min(_NAME_TERM_MAX_LENGTH, len(lowered))
    occurrences: List[tuple[int, int, str, tuple[Any, ...]]] = []

    for start in range(len(lowered)):
        limit = min(max_len, len(lowered) - start)
        for length in range(2, limit + 1):
            key = lowered[start:start + length]
            index_entries = index_map.get(key)
            fallback_entries = fallback_map.get(key)
            if not index_entries and not fallback_entries:
                continue
            raw_term = text[start:start + length]
            if not _is_eligible_name_term(raw_term):
                continue
            guarded_prefixes = _NAME_TERM_PREFIX_GUARDS.get(raw_term)
            if guarded_prefixes and start > 0 and text[start - 1] in guarded_prefixes:
                continue
            if not _is_latin_term_boundary_ok(text, start, start + length, raw_term):
                continue
            combined = tuple(index_entries or ()) + tuple(fallback_entries or ())
            occurrences.append((start, start + length, raw_term, combined))

    occurrences.sort(key=lambda item: (-(item[1] - item[0]), item[0]))
    selected: List[tuple[int, int, str, tuple[Any, ...]]] = []
    occupied: List[tuple[int, int]] = []
    for occurrence in occurrences:
        start, end = occurrence[0], occurrence[1]
        if any(not (end <= used_start or start >= used_end) for used_start, used_end in occupied):
            continue
        selected.append(occurrence)
        occupied.append((start, end))
    selected.sort(key=lambda item: item[0])
    return selected


def extract_stock_references(text: str) -> List[StockReference]:
    """Extract explicit codes and local name/alias references in message order."""
    if not text:
        return []

    events: List[tuple[int, int, StockReference]] = []
    for position, code in _extract_code_matches(text):
        events.append(
            (
                position,
                0,
                StockReference(code=code, name=_resolve_code_display_name(code), source="code"),
            )
        )
    for start, _end, term, entries in _extract_name_matches(text):
        reference = _resolve_name_candidates(entries, term)
        if reference is not None:
            events.append((start, 1, reference))

    events.sort(key=lambda item: (item[0], item[1]))
    references: List[StockReference] = []
    seen_codes: Set[str] = set()
    for _position, _kind, reference in events:
        if reference.code in seen_codes:
            continue
        seen_codes.add(reference.code)
        references.append(reference)
    return references


def _is_bare_ambiguous_ticker_message(message: str, stock_code: str) -> bool:
    """保留整条消息只有一个裸美股字母代码时的既有歧义处理（如 "AAPL"）。"""
    if not stock_code or not stock_code.isalpha():
        return False
    compact = _BARE_MESSAGE_PUNCTUATION_RE.sub("", message or "").upper()
    return compact == stock_code.upper()


def _is_compare_message(message: str, candidates: List[str], current_code: str) -> bool:
    if _STRONG_COMPARE_PATTERN.search(message):
        return True
    new_candidates = {code for code in candidates if code != current_code}
    if len(new_candidates) >= 2:
        return True
    if _CHOICE_COMPARE_PATTERN.search(message) and len(candidates) >= 2:
        return True
    if not _WEAK_COMPARE_HINT_PATTERN.search(message):
        return False
    if len(candidates) >= 2:
        return True

    if not new_candidates:
        return False

    for match in _LINKED_COMPARE_PATTERN.finditer(message):
        body_candidates = {
            reference.code
            for reference in extract_stock_references(f"比较 {match.group('body')}")
        }
        if body_candidates & new_candidates:
            return True
    return False


def _with_skills(context: Dict[str, Any], skills: Optional[Iterable[str]]) -> Dict[str, Any]:
    if skills is None:
        return context
    next_context = dict(context)
    next_context["skills"] = list(skills)
    return next_context


def _switch_context(
    context: Dict[str, Any],
    stock_code: str,
    *,
    stock_name: str = "",
) -> Dict[str, Any]:
    next_context = {
        key: value
        for key, value in context.items()
        if key not in SWITCH_CLEANUP_KEYS and key != "allowed_stock_codes"
    }
    next_context["stock_code"] = stock_code
    next_context["stock_name"] = stock_name
    return next_context


def resolve_stock_scope(
    message: str,
    context: Optional[Dict[str, Any]],
    *,
    skills: Optional[Iterable[str]] = None,
    strict_initial_scope: bool = False,
) -> StockScopeResolution:
    """Resolve the effective context and stock tool scope for one chat turn."""
    original_context = dict(context or {})
    message_text = message or ""
    current_code = _normalize_stock_code(original_context.get("stock_code"))
    invalid_context_code = bool(current_code and _is_denied_candidate(current_code, message_text))
    original_context.pop("allowed_stock_codes", None)
    if invalid_context_code:
        original_context.pop("stock_code", None)
        original_context.pop("stock_name", None)
        current_code = ""

    if not current_code:
        references = extract_stock_references(message_text)
        candidates = [reference.code for reference in references]
        if invalid_context_code or strict_initial_scope:
            if strict_initial_scope and not invalid_context_code and not references:
                return StockScopeResolution(
                    effective_context=_with_skills(original_context, skills),
                    stock_scope=None,
                )
            allowed = set(candidates)
            expected = candidates[0] if len(candidates) == 1 else ""
            effective_context = dict(original_context)
            mode = "switch" if expected else ("compare" if len(candidates) > 1 else "maintain")
            if expected:
                reference = references[0]
                effective_context["stock_code"] = expected
                effective_context["stock_name"] = (
                    reference.name if reference.source == "name" else ""
                )
            return StockScopeResolution(
                effective_context=_with_skills(effective_context, skills),
                stock_scope=StockScope(
                    expected_stock_code=expected,
                    allowed_stock_codes=allowed,
                    mode=mode,
                ),
            )
        if len(references) == 1:
            reference = references[0]
            effective_context = dict(original_context)
            effective_context["stock_code"] = reference.code
            if reference.source == "name":
                effective_context["stock_name"] = reference.name
            elif "stock_name" not in effective_context:
                effective_context["stock_name"] = ""
            return StockScopeResolution(
                effective_context=_with_skills(effective_context, skills),
                stock_scope=None,
            )
        return StockScopeResolution(
            effective_context=_with_skills(original_context, skills),
            stock_scope=None,
        )

    references = extract_stock_references(message_text)
    candidates = [reference.code for reference in references]
    new_references = [
        reference for reference in references if reference.code != current_code
    ]
    new_candidates = [reference.code for reference in new_references]
    mode = "maintain"
    effective_context = dict(original_context)
    expected = current_code
    allowed = {current_code}

    if _is_compare_message(message_text, candidates, current_code):
        mode = "compare"
        allowed.update(candidates)
    elif len(new_candidates) == 1 and not _is_bare_ambiguous_ticker_message(
        message_text, new_candidates[0]
    ):
        switch_reference = new_references[0]
        mode = "switch"
        expected = switch_reference.code
        allowed = {expected}
        effective_context = _switch_context(
            original_context,
            expected,
            stock_name=switch_reference.name if switch_reference.source == "name" else "",
        )

    effective_context["stock_code"] = expected if mode == "switch" else current_code
    effective_context = _with_skills(effective_context, skills)

    return StockScopeResolution(
        effective_context=effective_context,
        stock_scope=StockScope(
            expected_stock_code=expected,
            allowed_stock_codes=allowed,
            mode=mode,
        ),
    )
