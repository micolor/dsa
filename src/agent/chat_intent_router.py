# -*- coding: utf-8 -*-
"""Route one Chat turn to the single Agent or the multi-agent stock pipeline.

The multi-agent pipeline is a stock-analysis workflow (technical -> intelligence
-> risk -> specialists -> decision).  It is the right tool for "分析 600519",
but running it for "你好" or "我的持仓" wastes several LLM calls and data-source
timeouts, and its stage agents cannot reach the site-operation tools.

The router is deliberately rule based and cheap: it must not add another LLM
call before every message.  ``classify_chat_intent`` further splits single
Agent turns into lightweight modes (quote / technical / compare / site /
general) so the single Agent can expose only the tools that mode needs.
"""

from __future__ import annotations

import re
from typing import Any, Dict, Optional, Tuple

from src.agent.stock_scope import extract_stock_references


# Explicit full-analysis intent.  These requests go to the multi pipeline and
# justify a broad stock-analysis tool surface.
_FULL_KEYWORDS = (
    "分析", "能买", "值得买", "买吗", "卖吗", "买入", "卖出", "持有", "目标价",
    "止损", "止盈", "估值", "基本面", "财报", "业绩", "新闻", "公告", "消息",
    "情报", "机构", "主力", "风险", "策略", "信号", "分红", "除权", "怎么看",
    "怎么样", "缠论", "波浪",
)

# Technical-analysis-only questions do not need news/fundamental flow.
_TECHNICAL_KEYWORDS = (
    "技术面", "技术分析", "技术指标", "走势", "趋势", "K线", "均线", "MACD",
    "RSI", "支撑", "压力", "量价", "量能", "成交量", "放量", "缩量", "筹码",
    "资金流", "形态", "金叉", "死叉", "回踩", "突破", "布林", "KDJ",
)

# Simple quote / company-profile questions.
_QUOTE_KEYWORDS = (
    "多少钱", "价格", "现价", "股价", "报价", "涨跌幅", "涨跌", "现在多少",
    "市值", "是什么公司", "什么公司", "哪家公司", "哪个公司", "股票代码",
    "上市",
)

# Compare questions analyze every mentioned stock side by side.
_COMPARE_KEYWORDS = (
    "比较", "对比", "哪个好", "哪只",
)
_COMPARE_ASCII_RE = re.compile(r"(?<![a-z0-9])(?:vs|pk)(?![a-z0-9])", re.IGNORECASE)

# Questions about DSA's own data or operations.  These must go to the single
# Agent because the site-operation tools are not registered on stage agents.
_SITE_KEYWORDS = (
    "持仓", "账户", "组合", "自选", "告警", "配置", "设置", "历史", "回测",
    "选股", "模拟盘", "任务", "情报源", "调度", "通知", "用量", "token",
    "报告", "记录", "净值", "基金", "复盘", "汇率", "投递",
    # 研究模块页面术语：“AI 建议”不是个股分析请求，且 “AI” 容易被识别成美股
    # 代码 C3.ai。这里显式归入站点意图，避免落到 quote/full/compare 或 multi 流水线。
    "ai建议", "ai 建议", "ai信号", "ai 信号", "ai选股", "ai 选股", "ai回测", "ai 回测",
    "研究模块", "研究工作台", "选股策略", "选股结果", "回测结果", "回测准确率",
    "预测准确率", "信号后验", "信号表现", "决策信号", "ai signal", "ai signals",
    "decision signal", "screening", "backtest",
)

# Low-risk actions / proposals that are only reachable from the single Agent.
_ACTION_KEYWORDS = (
    "加入自选", "移出自选", "加自选", "删自选", "启停", "启用告警",
    "创建", "新建", "修改", "编辑", "停用", "启用",
    "停用告警", "试运行", "刷新汇率", "刷新行情", "刷新数据", "刷新估值",
    "刷新自选", "刷新模拟盘", "刷新缓存", "删除", "重置", "导入", "导出",
    "立即执行", "跑一次", "提交任务", "测试渠道",
)

# Recurring-schedule requests must reach the single Agent that owns the
# scheduled-task tools.  Words such as "每天" alone would be too broad, so this
# list only matches explicit scheduling phrasing.
_SCHEDULE_KEYWORDS = (
    "定时任务", "定时执行", "计划任务", "创建任务", "新建任务",
    "每天", "每周", "每日", "工作日", "日程", "提醒我",
    "监控", "盯盘", "盯着", "监控计划",
)

# Market-wide questions use market tools rather than a single stock pipeline.
_MARKET_KEYWORDS = (
    "大盘", "指数", "板块", "行业", "市场", "行情", "涨跌", "成交量",
)

_FUND_KEYWORDS = (
    "基金", "净值", "定投", "场外", "ETF", "LOF", "联接", "货币基金",
    "债券基金", "混合基金",
)

# Obvious smalltalk / capability questions need no tools at all.
_GENERAL_SMALLTALK_KEYWORDS = (
    "你好", "您好", "嗨", "哈喽", "早上好", "晚上好", "再见", "拜拜",
    "谢谢", "感谢", "多谢", "在吗", "你能做什么", "你会做什么",
    "你能干什么", "你会什么", "有什么功能", "怎么用", "使用说明",
    "帮助", "介绍一下你", "你是谁",
)
_GENERAL_SMALLTALK_ASCII_RE = re.compile(
    r"\b(?:hi|hello|hey|thanks|thank\s+you)\b",
    re.IGNORECASE,
)

_SHORT_FOLLOW_UP_RE = re.compile(r"[？?]|吗|呢|如何|哪里|继续|然后|再说说")
_STRIP_WHITESPACE_RE = re.compile(r"\s+")

# ---------------------------------------------------------------------------
# Per-intent tool subsets
# ---------------------------------------------------------------------------

_QUOTE_TOOL_NAMES = (
    "get_realtime_quote",
    "get_stock_info",
)

_TECHNICAL_TOOL_NAMES = (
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
)

_COMPARE_TOOL_NAMES = _TECHNICAL_TOOL_NAMES + (
    "search_stock_news",
    "search_comprehensive_intel",
    "get_stock_backtest_summary",
)

_FULL_TOOL_NAMES = (
    "get_realtime_quote",
    "get_daily_history",
    "get_chip_distribution",
    "get_analysis_context",
    "get_stock_info",
    "get_capital_flow",
    "analyze_trend",
    "calculate_ma",
    "get_volume_analysis",
    "analyze_pattern",
    "search_stock_news",
    "search_comprehensive_intel",
    "get_stock_backtest_summary",
    "get_skill_backtest_summary",
    "get_strategy_backtest_summary",
)

_SITE_TOOL_NAMES = (
    # Site read views
    "get_history_view",
    "get_alert_view",
    "get_analysis_task_view",
    "get_config_view",
    "get_backtest_view",
    "get_stock_backtest_summary",
    "get_screening_view",
    "get_signal_view",
    "get_fund_review_view",
    "get_paper_view",
    "get_portfolio_ledger_view",
    "get_intelligence_view",
    "get_scheduler_view",
    "get_usage_view",
    "get_data_quality_view",
    "get_notification_delivery_view",
    "get_inbox_view",
    "get_scheduled_tasks_view",
    # Market views
    "get_market_indices",
    "get_sector_rankings",
    # Direct low-risk actions
    "manage_watchlist",
    "set_alert_rule_enabled",
    "dry_run_alert_rule",
    "refresh_fx_rates",
    "refresh_paper_valuation",
    "test_intelligence_source",
    "test_llm_channel",
    # Scheduled tasks
    "create_scheduled_task",
    "update_scheduled_task",
    "set_scheduled_task_enabled",
    "run_scheduled_task_now",
    # Proposals
    "propose_portfolio_trade",
    "propose_portfolio_ledger_entry",
    "propose_portfolio_account_change",
    "propose_signal_change",
    "propose_paper_reset",
    "propose_history_deletion",
    "propose_intelligence_source_change",
    "propose_config_update",
    "propose_scheduler_run",
    "propose_notification_test",
    "propose_portfolio_trade_delete",
    "propose_alert_rule_change",
    "propose_scheduled_task_delete",
    # Background tasks
    "start_stock_analysis",
    "start_market_review",
    "run_backtest",
    "start_screening",
    "fetch_intelligence",
    "backfill_fund_nav_reviews",
    "run_fund_nav_reviews",
    "run_signal_outcomes",
    "backfill_paper_signals",
    "run_proactive_brief",
    "run_proactive_events",
    "run_proactive_weekly",
    "run_proactive_opportunity",
    "run_proactive_data_refresh",
    "run_paper_auto_trade",
    # Core reads so mixed queries like "我的持仓里的中芯国际怎么样" work
    "get_portfolio_snapshot",
    "get_realtime_quote",
    "get_stock_info",
    "get_daily_history",
    "analyze_trend",
    "get_chip_distribution",
    "get_capital_flow",
    "get_analysis_context",
)

# Site operations are powerful but numerous (~66 tools).  Only expose the
# group matching the user's request; ambiguous requests keep the full site set
# as a safe fallback so destructive/less-common actions never disappear.
_SITE_CORE_STOCK_READS = (
    "get_portfolio_snapshot",
    "get_realtime_quote",
    "get_stock_info",
    "get_daily_history",
    "analyze_trend",
    "get_chip_distribution",
    "get_capital_flow",
    "get_analysis_context",
)

_SITE_MARKET_READS = (
    "get_market_indices",
    "get_sector_rankings",
)

_SITE_PORTFOLIO_TOOLS = (
    "get_portfolio_snapshot",
    "get_portfolio_ledger_view",
    "get_paper_view",
    "get_fund_review_view",
    "get_signal_view",
    "refresh_paper_valuation",
    "refresh_fx_rates",
    "propose_portfolio_trade",
    "propose_portfolio_trade_delete",
    "propose_portfolio_ledger_entry",
    "propose_portfolio_account_change",
    "propose_paper_reset",
    "backfill_fund_nav_reviews",
    "run_fund_nav_reviews",
    "backfill_paper_signals",
    "run_paper_auto_trade",
)

_SITE_FUND_TOOLS = (
    "get_fund_review_view",
    "get_portfolio_snapshot",
    "get_portfolio_ledger_view",
    "get_history_view",
    "backfill_fund_nav_reviews",
    "run_fund_nav_reviews",
)

_SITE_WATCHLIST_TOOLS = (
    "manage_watchlist",
    "get_portfolio_snapshot",
    "refresh_fx_rates",
)

_SITE_ALERT_TOOLS = (
    "get_alert_view",
    "set_alert_rule_enabled",
    "dry_run_alert_rule",
    "propose_alert_rule_change",
)

_SITE_HISTORY_TOOLS = (
    "get_history_view",
    "get_backtest_view",
    "get_stock_backtest_summary",
    "get_screening_view",
    "get_signal_view",
    "get_analysis_task_view",
    "run_backtest",
    "start_screening",
    "start_stock_analysis",
    "run_signal_outcomes",
    "propose_history_deletion",
    "propose_signal_change",
)

_SITE_INTELLIGENCE_TOOLS = (
    "get_intelligence_view",
    "get_inbox_view",
    "fetch_intelligence",
    "test_intelligence_source",
    "propose_intelligence_source_change",
    "run_proactive_brief",
    "run_proactive_events",
    "run_proactive_weekly",
    "run_proactive_opportunity",
    "run_proactive_data_refresh",
)

_SITE_SYSTEM_TOOLS = (
    "get_config_view",
    "get_usage_view",
    "get_data_quality_view",
    "get_notification_delivery_view",
    "get_inbox_view",
    "test_llm_channel",
    "refresh_fx_rates",
    "propose_config_update",
    "propose_notification_test",
    "propose_scheduler_run",
)

_SITE_SCHEDULE_TOOLS = (
    "get_scheduled_tasks_view",
    "get_scheduler_view",
    "get_analysis_task_view",
    "get_scheduled_tasks_view",
    "create_scheduled_task",
    "update_scheduled_task",
    "set_scheduled_task_enabled",
    "run_scheduled_task_now",
    "propose_scheduled_task_delete",
    "propose_scheduler_run",
    "start_stock_analysis",
    "start_market_review",
    "run_backtest",
    "start_screening",
    "fetch_intelligence",
    "backfill_fund_nav_reviews",
    "run_fund_nav_reviews",
    "run_signal_outcomes",
    "backfill_paper_signals",
    "run_paper_auto_trade",
    "run_proactive_brief",
    "run_proactive_events",
    "run_proactive_weekly",
    "run_proactive_opportunity",
    "run_proactive_data_refresh",
)

_SITE_MARKET_TOOLS = (
    "get_market_indices",
    "get_sector_rankings",
    "get_history_view",
    "get_intelligence_view",
    "fetch_intelligence",
    "start_market_review",
    "run_proactive_brief",
    "run_proactive_events",
    "run_proactive_weekly",
    "run_proactive_opportunity",
)

_SITE_MIXED_STOCK_TOOLS = tuple(dict.fromkeys(
    _SITE_CORE_STOCK_READS
    + _SITE_MARKET_READS
    + _SITE_PORTFOLIO_TOOLS
    + _SITE_HISTORY_TOOLS
    + _SITE_WATCHLIST_TOOLS
    + ("start_stock_analysis",)
))

_SITE_SCHEDULE_MESSAGE_KEYWORDS = _SCHEDULE_KEYWORDS + (
    "定时任务", "定时执行", "计划任务", "调度", "任务列表", "任务"
)
_SITE_WATCHLIST_KEYWORDS = ("自选", "关注列表")
_SITE_ALERT_KEYWORDS = ("告警", "提醒")
_SITE_PORTFOLIO_KEYWORDS = (
    "持仓", "账户", "组合", "仓位", "资产", "盈亏", "成本", "模拟盘",
)
_SITE_HISTORY_KEYWORDS = (
    "历史", "回测", "选股", "筛选", "信号", "报告", "记录", "复盘",
    "ai建议", "ai 建议", "ai signal", "ai signals", "决策信号", "研究模块",
    "研究工作台", "选股策略", "选股结果", "回测结果", "策略表现", "命中率",
    "胜率", "准确率", "后验", "候选", "热点", "题材", "screening", "backtest",
    "research",
)
_SITE_INTELLIGENCE_KEYWORDS = ("情报", "资讯源", "抓取资讯", "抓取情报")
_SITE_SYSTEM_KEYWORDS = (
    "配置", "设置", "用量", "token", "通知", "投递", "汇率",
    "数据质量", "系统状态", "渠道", "缓存",
)
_SITE_MARKET_KEYWORDS_EXTRA = (
    "大盘", "指数", "板块", "行业", "市场", "行情", "涨跌", "成交量",
    "热点", "资讯", "新闻", "北向", "涨停",
)


def _site_tool_names_for_message(message: str) -> Tuple[str, ...]:
    """Return a sub-intent tool subset for a site-operation question."""
    text = (message or "").strip()
    lowered = text.lower()
    references = extract_stock_references(text)
    has_stock_ref = bool(references)

    if not text:
        return _SITE_TOOL_NAMES

    def _selected(*groups: Tuple[str, ...], include_core: bool = False) -> set[str]:
        names: set[str] = set()
        for group in groups:
            names.update(group)
        if include_core:
            names.update(_SITE_CORE_STOCK_READS)
        return names

    if _contains_any(text, _SITE_SCHEDULE_MESSAGE_KEYWORDS):
        selected = _selected(_SITE_SCHEDULE_TOOLS, include_core=True)
    elif _contains_any(text, _FUND_KEYWORDS):
        selected = _selected(_SITE_FUND_TOOLS, _SITE_PORTFOLIO_TOOLS, include_core=True)
    elif _contains_any(text, _SITE_WATCHLIST_KEYWORDS):
        selected = _selected(_SITE_WATCHLIST_TOOLS)
        if has_stock_ref:
            selected.update(_SITE_MIXED_STOCK_TOOLS)
    elif _contains_any(text, _SITE_ALERT_KEYWORDS):
        selected = _selected(_SITE_ALERT_TOOLS)
    elif _contains_any(text, _SITE_PORTFOLIO_KEYWORDS):
        selected = _selected(_SITE_PORTFOLIO_TOOLS, include_core=True)
        if has_stock_ref:
            selected.update(_SITE_MIXED_STOCK_TOOLS)
    elif _contains_any(text, _SITE_HISTORY_KEYWORDS):
        selected = _selected(_SITE_HISTORY_TOOLS)
        if has_stock_ref:
            selected.update(_SITE_MIXED_STOCK_TOOLS)
    elif _contains_any(text, _SITE_MARKET_KEYWORDS_EXTRA):
        selected = _selected(_SITE_MARKET_TOOLS, _SITE_MARKET_READS)
        if has_stock_ref:
            selected.update(_SITE_MIXED_STOCK_TOOLS)
    elif _contains_any(text, _SITE_INTELLIGENCE_KEYWORDS):
        selected = _selected(_SITE_INTELLIGENCE_TOOLS)
    elif _contains_any(text, _SITE_SYSTEM_KEYWORDS):
        selected = _selected(_SITE_SYSTEM_TOOLS)
    else:
        # Unknown site action: keep the full surface so no write/action tool is
        # silently lost.
        return _SITE_TOOL_NAMES

    if "token" in lowered or "用量" in text:
        selected.update(_SITE_SYSTEM_TOOLS)

    return tuple(name for name in _SITE_TOOL_NAMES if name in selected)


_INTENT_TOOL_NAMES: Dict[str, Tuple[str, ...]] = {
    "quote": _QUOTE_TOOL_NAMES,
    "technical": _TECHNICAL_TOOL_NAMES,
    "compare": _COMPARE_TOOL_NAMES,
    "full": _FULL_TOOL_NAMES,
    "site": _SITE_TOOL_NAMES,
}


def _contains_any(text: str, keywords: tuple[str, ...]) -> bool:
    lowered = text.lower()
    return any(keyword.lower() in lowered for keyword in keywords)


def _is_smalltalk(message: str) -> bool:
    text = (message or "").strip()
    if not text:
        return False
    if _contains_any(text, _GENERAL_SMALLTALK_KEYWORDS):
        return True
    return bool(_GENERAL_SMALLTALK_ASCII_RE.search(text))


def classify_chat_intent(
    message: str,
    context: Optional[Dict[str, Any]] = None,
) -> str:
    """Return ``quote`` / ``technical`` / ``full`` / ``compare`` / ``site`` / ``general``."""
    text = (message or "").strip()
    if not text:
        return "general"

    # Site/action/schedule/fund questions always own the turn, even when a
    # stock code is present (e.g. "把 600519 加入自选").
    if text.lower().startswith("fund:") or _contains_any(text, _FUND_KEYWORDS):
        return "site"
    if _contains_any(text, _SCHEDULE_KEYWORDS):
        return "site"
    if _contains_any(text, _ACTION_KEYWORDS):
        return "site"
    if _contains_any(text, _SITE_KEYWORDS):
        return "site"

    references = extract_stock_references(text)
    context_code = str((context or {}).get("stock_code") or "").strip()

    # A market-wide question ("今天大盘怎么样") is not a stock job.
    if not references and not context_code and (
        _contains_any(text, _MARKET_KEYWORDS)
        or _contains_any(text, ("资讯", "新闻"))
    ):
        return "site"

    if not references and not context_code:
        return "general"

    if (
        len(references) > 1
        or _contains_any(text, _COMPARE_KEYWORDS)
        or _COMPARE_ASCII_RE.search(text)
    ):
        return "compare"

    if _contains_any(text, _FULL_KEYWORDS):
        return "full"

    if _contains_any(text, _TECHNICAL_KEYWORDS):
        return "technical"

    # Follow-ups such as "那现在呢？" / "继续" / "再说说" keep the current stock
    # context and full-analysis behavior.
    compact = _STRIP_WHITESPACE_RE.sub("", text)
    if (
        context_code
        and not references
        and len(compact) <= 40
        and _SHORT_FOLLOW_UP_RE.search(text)
    ):
        return "full"

    # Explicit quote keywords or explicit stock scope without analysis intent.
    return "quote"


def allowed_tool_names_for_intent(
    mode: str,
    message: str = "",
) -> Optional[Tuple[str, ...]]:
    """Return the allowed tool names for an intent mode.

    ``None`` keeps the full registry (fallback for unknown general turns);
    an empty tuple exposes zero tools (obvious smalltalk).
    """
    normalized = str(mode or "").strip().lower()
    if normalized == "general":
        return () if _is_smalltalk(message) else None
    if normalized == "site":
        return _site_tool_names_for_message(message)
    return _INTENT_TOOL_NAMES.get(normalized)


def route_chat_intent(
    message: str,
    context: Optional[Dict[str, Any]] = None,
    *,
    agent_arch: str = "single",
) -> str:
    """Return ``"multi"`` only for full stock-analysis mode, else ``"single"``."""
    if str(agent_arch or "").strip().lower() != "multi":
        return "single"

    text = (message or "").strip()
    if not text:
        return "single"

    return "multi" if classify_chat_intent(text, context) == "full" else "single"
