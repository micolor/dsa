# -*- coding: utf-8 -*-
"""问股意图分层与路由：只有 full 模式进入 multi 流水线。"""

from __future__ import annotations

import pytest

from src.agent.chat_intent_router import (
    allowed_tool_names_for_intent,
    classify_chat_intent,
    route_chat_intent,
)


@pytest.mark.parametrize(
    ("message", "context", "expected_mode"),
    [
        # site / actions / schedules / funds / market-wide
        ("你好", None, "general"),
        ("谢谢", None, "general"),
        ("今天天气怎么样", None, "general"),
        ("我的持仓现在怎么样", None, "site"),
        ("帮我查一下最近的分析历史", None, "site"),
        ("把 600519 加入自选", None, "site"),
        ("今天大盘怎么样", None, "site"),
        ("看一下板块排名", None, "site"),
        ("中欧医疗这个基金怎么样", None, "site"),
        ("帮我看看 005827 这只基金", None, "site"),
        ("每天8点帮我分析600519", None, "site"),
        ("创建一个每周一分析自选股的定时任务", None, "site"),
        ("每周五提醒我复盘持仓", None, "site"),
        ("每 15 分钟监控宁德时代，跌破 180 提醒我", None, "site"),
        ("盯着我的持仓，任何股票放量 3 倍时提醒", None, "site"),
        ("修改一下我的自选分组", None, "site"),
        ("新建一个持仓账户", None, "site"),
        ("帮我刷新汇率", {"stock_code": "600519", "stock_name": "贵州茅台"}, "site"),
        # 研究模块术语：AI 建议 / 决策信号不能被拆成美股代码 AI 或走 multi 流水线
        ("请基于当前「AI 建议」页面帮我做一次研究", None, "site"),
        ("请基于当前「AI 信号」页面帮我做一次研究", None, "site"),
        ("请基于当前「选股」页面帮我做一次研究", None, "site"),
        ("请基于当前「回测」页面帮我做一次研究", None, "site"),
        ("看看最近的AI建议", None, "site"),
        ("我的AI建议命中率怎么样", None, "site"),
        ("把 600519 的 AI 建议标记为已关闭", None, "site"),
        ("Read the current AI signals data", None, "site"),
        # quote
        ("600519 现在多少钱", None, "quote"),
        ("600519 现在多少钱？", None, "quote"),
        ("600519 现在多少钱", {"stock_code": "600519", "stock_name": "贵州茅台"}, "quote"),
        ("茅台现在多少钱", {"stock_code": "600519", "stock_name": "贵州茅台"}, "quote"),
        ("600519 是什么公司", None, "quote"),
        ("600519", None, "quote"),
        # technical
        ("帮我看下 AAPL 的支撑位", None, "technical"),
        ("600519 的 MACD 和均线走势", None, "technical"),
        ("看看 600519 的筹码和资金流", None, "technical"),
        ("600519 成交量放量了吗", None, "technical"),
        # full
        ("分析一下 600519", None, "full"),
        ("600519 现在能买吗", None, "full"),
        ("用缠论分析 600519", None, "full"),
        ("分析贵州茅台", None, "full"),
        ("分析贵州茅台", {"stock_code": "600519", "stock_name": "贵州茅台"}, "full"),
        ("茅台现在能买吗", None, "full"),
        ("分析 600519 的股价是否刷新高", None, "full"),
        ("那现在呢？", {"stock_code": "600519", "stock_name": "贵州茅台"}, "full"),
        ("继续", {"stock_code": "600519", "stock_name": "贵州茅台"}, "full"),
        ("再说说", {"stock_code": "600519", "stock_name": "贵州茅台"}, "full"),
        ("再说说风险", {"stock_code": "600519", "stock_name": "贵州茅台"}, "full"),
        # compare
        ("比较 600519 和 000858", None, "compare"),
        ("比较贵州茅台和五粮液", None, "compare"),
        ("比较贵州茅台和五粮液", {"stock_code": "600519", "stock_name": "贵州茅台"}, "compare"),
        ("600519 vs AAPL", None, "compare"),
        ("600519 PK 000858", None, "compare"),
        ("对比一下 600519 和 000858", None, "compare"),
        ("600519 和 000858 哪个好", None, "compare"),
    ],
)
def test_classify_chat_intent(message, context, expected_mode) -> None:
    assert classify_chat_intent(message, context) == expected_mode


@pytest.mark.parametrize(
    ("mode", "message", "expected"),
    [
        ("quote", "600519 现在多少钱", ("get_realtime_quote", "get_stock_info")),
        (
            "technical",
            "帮我看下 AAPL 的支撑位",
            (
                "get_realtime_quote",
                "get_daily_history",
                "analyze_trend",
                "calculate_ma",
                "get_volume_analysis",
                "analyze_pattern",
                "get_chip_distribution",
                "get_capital_flow",
                "get_stock_info",
                "get_analysis_context",
            ),
        ),
        ("compare", "比较 600519 和 000858", "non_empty"),
        ("site", "我的持仓", "non_empty"),
        ("site", "今天大盘怎么样", "non_empty"),
        ("general", "你好", ()),
        ("general", "你能做什么", ()),
        ("general", "谢谢", ()),
        ("general", "讲个笑话", None),
    ],
)
def test_allowed_tool_names_for_intent(mode, message, expected) -> None:
    names = allowed_tool_names_for_intent(mode, message)
    if expected == "non_empty":
        assert names is not None
        assert len(names) > 0
    else:
        assert names == expected


def test_site_tool_set_keeps_core_stock_reads_for_mixed_queries() -> None:
    names = allowed_tool_names_for_intent("site", "我的持仓里的中芯国际怎么样")
    assert names is not None
    for required in (
        "get_portfolio_snapshot",
        "get_market_indices",
        "get_sector_rankings",
        "get_history_view",
        "manage_watchlist",
        "start_stock_analysis",
        "get_realtime_quote",
        "get_stock_info",
        "get_daily_history",
        "analyze_trend",
        "get_chip_distribution",
        "get_capital_flow",
    ):
        assert required in names


def test_research_questions_expose_research_tools() -> None:
    for message in (
        "请基于当前「AI 建议」页面帮我做一次研究",
        "看看最近的AI建议",
        "我的AI建议命中率怎么样",
        "把 600519 的 AI 建议标记为已关闭",
        "请基于当前「选股」页面帮我做一次研究",
        "请基于当前「回测」页面帮我做一次研究",
    ):
        names = allowed_tool_names_for_intent("site", message)
        assert names is not None, message
        for required in (
            "get_signal_view",
            "get_screening_view",
            "get_backtest_view",
            "propose_signal_change",
            "run_backtest",
            "start_screening",
        ):
            assert required in names, (message, required)

    portfolio_names = allowed_tool_names_for_intent("site", "我的持仓里的AI建议")
    assert portfolio_names is not None
    assert "get_signal_view" in portfolio_names
    assert "get_portfolio_snapshot" in portfolio_names


def test_technical_prunes_news_and_compare_adds_news_backtest_without_site_tools() -> None:
    technical = allowed_tool_names_for_intent("technical", "600519 支撑位")
    assert technical is not None
    assert "search_stock_news" not in technical
    assert "get_history_view" not in technical
    assert "get_daily_history" in technical

    compare = allowed_tool_names_for_intent("compare", "600519 和 300750 对比")
    assert compare is not None
    for required in (
        "get_daily_history",
        "search_stock_news",
        "search_comprehensive_intel",
        "get_stock_backtest_summary",
    ):
        assert required in compare
    assert "get_history_view" not in compare


@pytest.mark.parametrize(
    ("message", "context"),
    [
        ("你好", None),
        ("谢谢", None),
        ("今天天气怎么样", None),
        ("我的持仓现在怎么样", None),
        ("帮我查一下最近的分析历史", None),
        ("把 600519 加入自选", None),
        ("今天大盘怎么样", None),
        ("看一下板块排名", None),
        ("中欧医疗这个基金怎么样", None),
        ("帮我看看 005827 这只基金", None),
        ("600519 是什么公司", None),
        ("每天8点帮我分析600519", None),
        ("创建一个每周一分析自选股的定时任务", None),
        ("每周五提醒我复盘持仓", None),
        ("修改一下我的自选分组", None),
        ("新建一个持仓账户", None),
    ],
)
def test_general_or_site_questions_stay_on_single_agent(message, context) -> None:
    assert route_chat_intent(message, context, agent_arch="multi") == "single"


@pytest.mark.parametrize(
    ("message", "context"),
    [
        ("分析一下 600519", None),
        ("600519 现在能买吗", None),
        ("用缠论分析 600519", None),
        ("分析贵州茅台", None),
        ("分析贵州茅台", {"stock_code": "600519", "stock_name": "贵州茅台"}),
        ("茅台现在能买吗", None),
        ("茅台现在能买吗", {"stock_code": "600519", "stock_name": "贵州茅台"}),
        ("分析 600519 的股价是否刷新高", None),
        ("那现在呢？", {"stock_code": "600519", "stock_name": "贵州茅台"}),
        ("再说说风险", {"stock_code": "600519", "stock_name": "贵州茅台"}),
    ],
)
def test_stock_analysis_questions_use_multi_pipeline(message, context) -> None:
    assert route_chat_intent(message, context, agent_arch="multi") == "multi"


@pytest.mark.parametrize(
    ("message", "context"),
    [
        ("600519 现在多少钱", None),
        ("600519 现在多少钱？", None),
        ("600519 现在多少钱", {"stock_code": "600519", "stock_name": "贵州茅台"}),
        ("600519 现在多少钱？", {"stock_code": "600519", "stock_name": "贵州茅台"}),
        ("茅台现在多少钱", {"stock_code": "600519", "stock_name": "贵州茅台"}),
        ("帮我刷新汇率", {"stock_code": "600519", "stock_name": "贵州茅台"}),
        ("刷新行情数据", None),
        ("比较贵州茅台和五粮液", None),
        ("比较贵州茅台和五粮液", {"stock_code": "600519", "stock_name": "贵州茅台"}),
        ("比较 600519 和 000858", None),
        ("帮我看下 AAPL 的支撑位", None),
    ],
)
def test_quote_technical_compare_and_actions_stay_on_single_agent(message, context) -> None:
    assert route_chat_intent(message, context, agent_arch="multi") == "single"


def test_single_arch_never_routes_to_multi() -> None:
    assert route_chat_intent("分析一下 600519", None, agent_arch="single") == "single"


def test_empty_message_stays_on_single_agent() -> None:
    assert route_chat_intent("", None, agent_arch="multi") == "single"
    assert classify_chat_intent("", None) == "general"
