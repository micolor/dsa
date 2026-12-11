# -*- coding: utf-8 -*-
"""Regression tests for the AnalysisContextPack runtime kill switch."""

from __future__ import annotations

from types import SimpleNamespace

from src.core.pipeline import StockAnalysisPipeline


def _pipeline(config: SimpleNamespace) -> StockAnalysisPipeline:
    pipeline = object.__new__(StockAnalysisPipeline)
    pipeline.config = config
    return pipeline


def test_disabled_context_pack_skips_builder(monkeypatch) -> None:
    pipeline = _pipeline(SimpleNamespace(analysis_context_pack_enabled=False))
    built = []

    monkeypatch.setattr(
        "src.core.pipeline.AnalysisContextBuilder.build",
        staticmethod(lambda artifacts: built.append(artifacts) or "pack"),
    )

    summary, overview = pipeline._build_analysis_context_pack_outputs(
        object(),
        report_language="zh",
        code="600519",
        query_id="q1",
    )

    assert (summary, overview) == ("", None)
    assert built == []


def test_context_pack_is_enabled_by_default(monkeypatch) -> None:
    pipeline = _pipeline(SimpleNamespace())

    monkeypatch.setattr(
        "src.core.pipeline.AnalysisContextBuilder.build",
        staticmethod(lambda artifacts: "pack"),
    )
    monkeypatch.setattr(
        "src.core.pipeline.format_analysis_context_pack_prompt_section",
        lambda pack, report_language: f"summary:{pack}",
    )
    monkeypatch.setattr(
        "src.core.pipeline.render_analysis_context_pack_overview",
        lambda pack, report_language: {"pack": pack},
    )

    summary, overview = pipeline._build_analysis_context_pack_outputs(
        object(),
        report_language="en",
        code="AAPL",
        query_id="q2",
    )

    assert summary == "summary:pack"
    assert overview == {"pack": "pack"}
