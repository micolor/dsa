# -*- coding: utf-8 -*-
"""问股标的识别：本地名称/别名解析与单标的切换规则。"""

from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import patch

from src.agent.stock_scope import (
    extract_stock_codes,
    extract_stock_references,
    resolve_stock_scope,
)
from src.data import stock_index_loader


def test_extract_stock_references_resolves_names_and_aliases():
    refs = extract_stock_references("分析贵州茅台")
    assert [(ref.code, ref.name, ref.source) for ref in refs] == [
        ("600519", "贵州茅台", "name")
    ]

    alias_refs = extract_stock_references("分析茅台")
    assert [(ref.code, ref.name, ref.source) for ref in alias_refs] == [
        ("600519", "贵州茅台", "name")
    ]


def test_extract_stock_references_prefers_cn_listing_over_hk_listing():
    catl = extract_stock_references("分析宁德时代")
    assert [ref.code for ref in catl] == ["300750"]

    smic = extract_stock_references("分析中芯国际")
    assert [ref.code for ref in smic] == ["688981"]

    tencent = extract_stock_references("分析腾讯")
    assert [(ref.code, ref.name) for ref in tencent] == [("HK00700", "腾讯控股")]


def test_extract_stock_references_preserves_order_and_dedupes_codes():
    refs = extract_stock_references("比较贵州茅台和五粮液")
    assert [ref.code for ref in refs] == ["600519", "000858"]
    assert [ref.name for ref in refs] == ["贵州茅台", "五粮液"]

    deduped = extract_stock_references("分析贵州茅台 600519")
    assert [ref.code for ref in deduped] == ["600519"]


def test_extract_stock_references_keeps_code_only_behavior_backwards_compatible():
    refs = extract_stock_references("分析 600519")
    assert [(ref.code, ref.name, ref.source) for ref in refs] == [
        ("600519", "贵州茅台", "code")
    ]
    assert extract_stock_codes("分析 600519") == ["600519"]
    assert extract_stock_references("分析不存在的公司") == []
    assert extract_stock_references("分析 300750")[0].code == "300750"


def test_ambiguous_cn_name_does_not_auto_resolve(tmp_path: Path):
    index_path = tmp_path / "stocks.index.json"
    index_path.write_text(
        json.dumps(
            [
                ["600001.SH", "600001", "测试重名公司", "ceshi", "cs", [], "CN", "stock", True, 100],
                ["600002.SH", "600002", "测试重名公司", "ceshi", "cs", [], "CN", "stock", True, 100],
            ],
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    stock_index_loader._clear_stock_index_cache_for_tests()
    try:
        with patch.object(
            stock_index_loader,
            "get_stock_index_candidate_paths",
            return_value=(index_path,),
        ):
            assert extract_stock_references("分析测试重名公司") == []
    finally:
        stock_index_loader._clear_stock_index_cache_for_tests()


def test_single_new_code_switches_even_without_switch_keyword():
    for message in ("300750 怎么样", "300750 能买吗", "300750 走势如何"):
        result = resolve_stock_scope(
            message,
            {"stock_code": "600519", "stock_name": "贵州茅台"},
        )
        assert result.stock_scope.mode == "switch"
        assert result.stock_scope.expected_stock_code == "300750"
        assert result.stock_scope.allowed_stock_codes == {"300750"}
        assert result.effective_context["stock_code"] == "300750"
        assert result.effective_context["stock_name"] == ""


def test_compare_message_with_multiple_new_codes_does_not_switch():
    result = resolve_stock_scope(
        "比较 300750 和 000858",
        {"stock_code": "600519", "stock_name": "贵州茅台"},
    )
    assert result.stock_scope.mode == "compare"
    assert result.effective_context["stock_code"] == "600519"
    assert result.stock_scope.allowed_stock_codes == {"600519", "300750", "000858"}


def test_name_switch_sets_resolved_display_name():
    result = resolve_stock_scope(
        "分析宁德时代",
        {"stock_code": "600519", "stock_name": "贵州茅台"},
    )
    assert result.stock_scope.mode == "switch"
    assert result.stock_scope.expected_stock_code == "300750"
    assert result.effective_context["stock_code"] == "300750"
    assert result.effective_context["stock_name"] == "宁德时代"


def test_compare_names_switches_to_compare_scope():
    result = resolve_stock_scope(
        "比较贵州茅台和五粮液",
        {"stock_code": "600519", "stock_name": "贵州茅台"},
    )
    assert result.stock_scope.mode == "compare"
    assert result.stock_scope.allowed_stock_codes == {"600519", "000858"}

    strict_result = resolve_stock_scope(
        "比较贵州茅台和五粮液",
        None,
        strict_initial_scope=True,
    )
    assert strict_result.stock_scope.mode == "compare"
    assert strict_result.stock_scope.expected_stock_code == ""
    assert strict_result.stock_scope.allowed_stock_codes == {"600519", "000858"}


def test_initial_scope_populates_effective_context_for_name_without_scope():
    result = resolve_stock_scope("分析贵州茅台", None)
    assert result.stock_scope is None
    assert result.effective_context["stock_code"] == "600519"
    assert result.effective_context["stock_name"] == "贵州茅台"

    strict_result = resolve_stock_scope("分析茅台", None, strict_initial_scope=True)
    assert strict_result.stock_scope.mode == "switch"
    assert strict_result.stock_scope.expected_stock_code == "600519"
    assert strict_result.effective_context["stock_name"] == "贵州茅台"


def test_ai_feature_terms_are_not_extracted_as_us_ticker():
    for message in (
        "请基于当前「AI 建议」页面帮我做一次研究",
        "看看最近的AI建议",
        "我的AI建议命中率怎么样",
        "把 600519 的 AI 建议标记为已关闭",
        "看看 AI 信号",
    ):
        codes = [ref.code for ref in extract_stock_references(message)]
        assert "AI" not in codes, message
    assert [ref.code for ref in extract_stock_references("把 600519 的 AI 建议标记为已关闭")] == [
        "600519"
    ]
    # 明确讨论美股 C3.ai 时仍保留代码识别能力。
    assert [ref.code for ref in extract_stock_references("分析 AI")] == ["AI"]
    assert [ref.code for ref in extract_stock_references("AI 股价怎么样")] == ["AI"]
