# -*- coding: utf-8 -*-
"""
===================================
A股自选股智能分析系统 - 存储层
===================================

职责：
1. 管理 SQLite 数据库连接（单例模式）
2. 定义 ORM 数据模型
3. 提供数据存取接口
4. 实现智能更新逻辑（断点续传）
"""

import atexit
from contextlib import contextmanager
import hashlib
import json
import logging
import re
import threading
import time
from datetime import datetime, date, timedelta, timezone
from typing import Optional, List, Dict, Any, TYPE_CHECKING, Tuple, Callable, Iterable, TypeVar, Union

import pandas as pd
from sqlalchemy import (
    create_engine,
    Column,
    String,
    Float,
    Boolean,
    Date,
    DateTime,
    Integer,
    ForeignKey,
    Index,
    UniqueConstraint,
    CheckConstraint,
    Text,
    text,
    select,
    and_,
    or_,
    delete,
    desc,
    event,
    func,
    inspect,
    MetaData,
    Table,
)
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import (
    declarative_base,
    sessionmaker,
    Session,
)
from sqlalchemy.exc import IntegrityError, OperationalError

from src.agent.provider_trace import PROVIDER_TRACE_RETENTION_LIMIT
from src.config import get_config
from src.schemas.decision_profile import extract_legacy_decision_profile
from src.utils.sniper_points import extract_sniper_points, parse_sniper_value

logger = logging.getLogger(__name__)
T = TypeVar("T")
CURRENT_SCHEMA_VERSION = "2026-06-05-create-all-baseline"
INTELLIGENCE_ITEM_NULL_SCOPE_VALUE = "__dsa_null_scope__"

# SQLAlchemy ORM 基类
Base = declarative_base()

if TYPE_CHECKING:
    from src.search_service import SearchResponse


def utc_naive_now() -> datetime:
    """Return current UTC time without tzinfo for SQLite DateTime columns."""
    return datetime.now(timezone.utc).replace(tzinfo=None)


def to_utc_naive_datetime(value: datetime) -> datetime:
    """Normalize aware datetimes to UTC-naive; treat naive values as UTC-naive."""
    if value.tzinfo is not None and value.utcoffset() is not None:
        return value.astimezone(timezone.utc).replace(tzinfo=None)
    return value


# === 数据模型定义 ===

class DatabaseSchemaMigration(Base):
    """Applied database schema version marker."""

    __tablename__ = 'schema_migrations'

    version = Column(String(64), primary_key=True)
    description = Column(String(255), nullable=False)
    applied_at = Column(DateTime, default=datetime.now, nullable=False, index=True)


class StockDaily(Base):
    """
    股票日线数据模型
    
    存储每日行情数据和计算的技术指标
    支持多股票、多日期的唯一约束
    """
    __tablename__ = 'stock_daily'
    
    # 主键
    id = Column(Integer, primary_key=True, autoincrement=True)
    
    # 股票代码（如 600519, 000001）
    code = Column(String(10), nullable=False, index=True)
    
    # 交易日期
    date = Column(Date, nullable=False, index=True)
    
    # OHLC 数据
    open = Column(Float)
    high = Column(Float)
    low = Column(Float)
    close = Column(Float)
    
    # 成交数据
    volume = Column(Float)  # 成交量（股）
    amount = Column(Float)  # 成交额（元）
    pct_chg = Column(Float)  # 涨跌幅（%）
    
    # 技术指标
    ma5 = Column(Float)
    ma10 = Column(Float)
    ma20 = Column(Float)
    volume_ratio = Column(Float)  # 量比
    
    # 数据来源
    data_source = Column(String(50))  # 记录数据来源（如 AkshareFetcher）
    
    # 更新时间
    created_at = Column(DateTime, default=datetime.now)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now)
    
    # 唯一约束：同一股票同一日期只能有一条数据
    __table_args__ = (
        UniqueConstraint('code', 'date', name='uix_code_date'),
        Index('ix_code_date', 'code', 'date'),
    )
    
    def __repr__(self):
        return f"<StockDaily(code={self.code}, date={self.date}, close={self.close})>"
    
    def to_dict(self) -> Dict[str, Any]:
        """转换为字典"""
        return {
            'code': self.code,
            'date': self.date,
            'open': self.open,
            'high': self.high,
            'low': self.low,
            'close': self.close,
            'volume': self.volume,
            'amount': self.amount,
            'pct_chg': self.pct_chg,
            'ma5': self.ma5,
            'ma10': self.ma10,
            'ma20': self.ma20,
            'volume_ratio': self.volume_ratio,
            'data_source': self.data_source,
        }


class PositionQuoteCache(Base):
    """
    持仓估值用的「每标的最新行情」缓存。
    供 PortfolioService._resolve_position_price 秒读，避免每次快照重算都同步走实时 provider 瀑布。
    请求路径只读本表（命中新鲜窗口即返回）；网络刷新由后台线程写回。
    """
    __tablename__ = 'position_quote_cache'

    # 主键：标的代码（如 600519 / SH601318 / HK00700）
    symbol = Column(String(20), primary_key=True)

    price = Column(Float, nullable=False)
    provider = Column(String(50))  # 实时行情来源，如 eastmoney / yfinance
    quote_date = Column(Date)  # 行情归属交易日（一般为获取当日）
    fetched_at = Column(DateTime, default=datetime.now)  # 本次取到的时间戳，用于新鲜度判定

    created_at = Column(DateTime, default=datetime.now)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now)

    def __repr__(self):
        return (
            f"<PositionQuoteCache(symbol={self.symbol}, price={self.price}, "
            f"fetched_at={self.fetched_at})>"
        )


class NewsIntel(Base):
    """
    新闻情报数据模型

    存储搜索到的新闻情报条目，用于后续分析与查询
    """
    __tablename__ = 'news_intel'

    id = Column(Integer, primary_key=True, autoincrement=True)

    # 关联用户查询操作
    query_id = Column(String(64), index=True)

    # 股票信息
    code = Column(String(10), nullable=False, index=True)
    name = Column(String(50))

    # 搜索上下文
    dimension = Column(String(32), index=True)  # latest_news / risk_check / earnings / market_analysis / industry
    query = Column(String(255))
    provider = Column(String(32), index=True)

    # 新闻内容
    title = Column(String(300), nullable=False)
    snippet = Column(Text)
    url = Column(String(1000), nullable=False)
    source = Column(String(100))
    published_date = Column(DateTime, index=True)

    # 入库时间
    fetched_at = Column(DateTime, default=datetime.now, index=True)
    query_source = Column(String(32), index=True)  # bot/web/cli/system
    requester_platform = Column(String(20))
    requester_user_id = Column(String(64))
    requester_user_name = Column(String(64))
    requester_chat_id = Column(String(64))
    requester_message_id = Column(String(64))
    requester_query = Column(String(255))

    __table_args__ = (
        UniqueConstraint('url', name='uix_news_url'),
        Index('ix_news_code_pub', 'code', 'published_date'),
    )

    def __repr__(self) -> str:
        return f"<NewsIntel(code={self.code}, title={self.title[:20]}...)>"


class IntelligenceSource(Base):
    """可配置资讯源。"""

    __tablename__ = 'intelligence_sources'

    id = Column(Integer, primary_key=True, autoincrement=True)
    name = Column(String(100), nullable=False, unique=True, index=True)
    source_type = Column(String(32), nullable=False, default='rss', index=True)
    url = Column(String(1000), nullable=False)
    enabled = Column(Boolean, nullable=False, default=True, index=True)
    scope_type = Column(String(32), nullable=False, default='market', index=True)
    scope_value = Column(String(64), index=True)
    market = Column(String(32), nullable=False, default='cn', index=True)
    description = Column(Text)
    last_status = Column(String(32))
    last_error = Column(Text)
    last_fetched_at = Column(DateTime, index=True)
    created_at = Column(DateTime, default=datetime.now, index=True)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now, index=True)

    __table_args__ = (
        Index('ix_intel_source_scope', 'scope_type', 'scope_value', 'market'),
    )


class IntelligenceItem(Base):
    """沉淀后的资讯 / 情报条目。"""

    __tablename__ = 'intelligence_items'

    id = Column(Integer, primary_key=True, autoincrement=True)
    source_id = Column(Integer, ForeignKey('intelligence_sources.id', ondelete='SET NULL'), nullable=True, index=True)
    source_name = Column(String(100), index=True)
    source_type = Column(String(32), nullable=False, default='rss', index=True)
    title = Column(String(300), nullable=False)
    summary = Column(Text)
    url = Column(String(1000), nullable=False, index=True)
    source = Column(String(100))
    published_at = Column(DateTime, index=True)
    fetched_at = Column(DateTime, default=datetime.now, index=True)
    scope_type = Column(String(32), nullable=False, default='market', index=True)
    scope_value = Column(String(64), nullable=False, default=INTELLIGENCE_ITEM_NULL_SCOPE_VALUE, index=True)
    market = Column(String(32), nullable=False, default='cn', index=True)
    raw_payload = Column(Text)

    __table_args__ = (
        UniqueConstraint(
            'source_id',
            'url',
            'scope_type',
            'scope_value',
            'market',
            name='uix_intel_item_source_scope_url',
        ),
        Index('ix_intel_item_scope_time', 'scope_type', 'scope_value', 'market', 'published_at'),
        Index('ix_intel_item_fetch_time', 'fetched_at'),
    )


class FundamentalSnapshot(Base):
    """
    基本面上下文快照（P0 write-only）。

    仅用于写入，主链路不依赖读取该表，便于后续回测/画像扩展。
    """
    __tablename__ = 'fundamental_snapshot'

    id = Column(Integer, primary_key=True, autoincrement=True)
    query_id = Column(String(64), nullable=False, index=True)
    code = Column(String(10), nullable=False, index=True)
    payload = Column(Text, nullable=False)
    source_chain = Column(Text)
    coverage = Column(Text)
    created_at = Column(DateTime, default=datetime.now, index=True)

    __table_args__ = (
        Index('ix_fundamental_snapshot_query_code', 'query_id', 'code'),
        Index('ix_fundamental_snapshot_created', 'created_at'),
    )

    def __repr__(self) -> str:
        return f"<FundamentalSnapshot(query_id={self.query_id}, code={self.code})>"


class ScreeningRun(Base):
    """A completed built-in screening run persisted by DSA."""

    __tablename__ = 'screening_runs'

    id = Column(Integer, primary_key=True, autoincrement=True)
    run_id = Column(String(64), nullable=False, unique=True, index=True)
    strategy = Column(String(64), nullable=False, index=True)
    market = Column(String(16), nullable=False, index=True)
    snapshot_source = Column(String(64), index=True)
    snapshot_count = Column(Integer)
    after_filter_count = Column(Integer)
    candidate_count = Column(Integer, nullable=False, default=0)
    llm_ranked = Column(Boolean)
    daily_enriched = Column(Boolean)
    source_errors_json = Column(Text)
    warnings_json = Column(Text)
    result_json = Column(Text, nullable=False)
    created_at = Column(DateTime, default=utc_naive_now, nullable=False, index=True)

    __table_args__ = (
        Index('ix_screening_run_strategy_created', 'strategy', 'created_at'),
        Index('ix_screening_run_market_created', 'market', 'created_at'),
    )


class AnalysisHistory(Base):
    """
    分析结果历史记录模型

    保存每次分析结果，支持按 query_id/股票代码检索
    """
    __tablename__ = 'analysis_history'

    id = Column(Integer, primary_key=True, autoincrement=True)

    # 关联查询链路
    query_id = Column(String(64), index=True)

    # 股票信息
    code = Column(String(10), nullable=False, index=True)
    name = Column(String(50))
    report_type = Column(String(16), index=True)

    # 核心结论
    sentiment_score = Column(Integer)
    operation_advice = Column(String(20))
    trend_prediction = Column(String(50))
    analysis_summary = Column(Text)

    # 详细数据
    raw_result = Column(Text)
    news_content = Column(Text)
    context_snapshot = Column(Text)

    # 狙击点位（用于回测）
    ideal_buy = Column(Float)
    secondary_buy = Column(Float)
    stop_loss = Column(Float)
    take_profit = Column(Float)

    created_at = Column(DateTime, default=datetime.now, index=True)

    __table_args__ = (
        Index('ix_analysis_code_time', 'code', 'created_at'),
    )

    def to_dict(self) -> Dict[str, Any]:
        """转换为字典"""
        return {
            'id': self.id,
            'query_id': self.query_id,
            'code': self.code,
            'name': self.name,
            'report_type': self.report_type,
            'sentiment_score': self.sentiment_score,
            'operation_advice': self.operation_advice,
            'trend_prediction': self.trend_prediction,
            'analysis_summary': self.analysis_summary,
            'raw_result': self.raw_result,
            'news_content': self.news_content,
            'context_snapshot': self.context_snapshot,
            'ideal_buy': self.ideal_buy,
            'secondary_buy': self.secondary_buy,
            'stop_loss': self.stop_loss,
            'take_profit': self.take_profit,
            'created_at': self.created_at.isoformat() if self.created_at else None,
        }


class BacktestResult(Base):
    """单条分析记录的回测结果。"""

    __tablename__ = 'backtest_results'

    id = Column(Integer, primary_key=True, autoincrement=True)

    analysis_history_id = Column(
        Integer,
        ForeignKey('analysis_history.id'),
        nullable=False,
        index=True,
    )

    # 冗余字段，便于按股票筛选
    code = Column(String(10), nullable=False, index=True)
    analysis_date = Column(Date, index=True)

    # 回测参数
    eval_window_days = Column(Integer, nullable=False, default=10)
    engine_version = Column(String(16), nullable=False, default='v1')

    # 状态
    eval_status = Column(String(16), nullable=False, default='pending')
    evaluated_at = Column(DateTime, default=datetime.now, index=True)

    # 建议快照（避免未来分析字段变化导致回测不可解释）
    operation_advice = Column(String(20))
    position_recommendation = Column(String(8))  # long/cash

    # 价格与收益
    start_price = Column(Float)
    end_close = Column(Float)
    max_high = Column(Float)
    min_low = Column(Float)
    stock_return_pct = Column(Float)

    # 方向与结果
    direction_expected = Column(String(16))  # up/down/flat/not_down
    direction_correct = Column(Boolean, nullable=True)
    outcome = Column(String(16))  # win/loss/neutral

    # 目标价命中（仅 long 且配置了止盈/止损时有意义）
    stop_loss = Column(Float)
    take_profit = Column(Float)
    hit_stop_loss = Column(Boolean)
    hit_take_profit = Column(Boolean)
    first_hit = Column(String(16))  # take_profit/stop_loss/ambiguous/neither/not_applicable
    first_hit_date = Column(Date)
    first_hit_trading_days = Column(Integer)

    # 模拟执行（long-only）
    simulated_entry_price = Column(Float)
    simulated_exit_price = Column(Float)
    simulated_exit_reason = Column(String(24))  # stop_loss/take_profit/window_end/cash/ambiguous_stop_loss
    simulated_return_pct = Column(Float)

    __table_args__ = (
        UniqueConstraint(
            'analysis_history_id',
            'eval_window_days',
            'engine_version',
            name='uix_backtest_analysis_window_version',
        ),
        Index('ix_backtest_code_date', 'code', 'analysis_date'),
    )


class BacktestSummary(Base):
    """回测汇总指标（按股票或全局）。"""

    __tablename__ = 'backtest_summaries'

    id = Column(Integer, primary_key=True, autoincrement=True)

    scope = Column(String(16), nullable=False, index=True)  # overall/stock
    code = Column(String(16), index=True)

    eval_window_days = Column(Integer, nullable=False, default=10)
    engine_version = Column(String(16), nullable=False, default='v1')
    computed_at = Column(DateTime, default=datetime.now, index=True)

    # 计数
    total_evaluations = Column(Integer, default=0)
    completed_count = Column(Integer, default=0)
    insufficient_count = Column(Integer, default=0)
    long_count = Column(Integer, default=0)
    cash_count = Column(Integer, default=0)

    win_count = Column(Integer, default=0)
    loss_count = Column(Integer, default=0)
    neutral_count = Column(Integer, default=0)

    # 准确率/胜率
    direction_accuracy_pct = Column(Float)
    win_rate_pct = Column(Float)
    neutral_rate_pct = Column(Float)

    # 收益
    avg_stock_return_pct = Column(Float)
    avg_simulated_return_pct = Column(Float)

    # 目标价触发统计（仅 long 且配置止盈/止损时统计）
    stop_loss_trigger_rate = Column(Float)
    take_profit_trigger_rate = Column(Float)
    ambiguous_rate = Column(Float)
    avg_days_to_first_hit = Column(Float)

    # 诊断字段（JSON 字符串）
    advice_breakdown_json = Column(Text)
    diagnostics_json = Column(Text)

    __table_args__ = (
        UniqueConstraint(
            'scope',
            'code',
            'eval_window_days',
            'engine_version',
            name='uix_backtest_summary_scope_code_window_version',
        ),
    )


class PortfolioAccount(Base):
    """Portfolio account metadata."""

    __tablename__ = 'portfolio_accounts'

    id = Column(Integer, primary_key=True, autoincrement=True)
    owner_id = Column(String(64), index=True)
    name = Column(String(64), nullable=False)
    broker = Column(String(64))
    market = Column(String(8), nullable=False, default='cn', index=True)  # cn/hk/us
    base_currency = Column(String(8), nullable=False, default='CNY')
    is_active = Column(Boolean, nullable=False, default=True, index=True)
    created_at = Column(DateTime, default=datetime.now, index=True)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now)

    __table_args__ = (
        Index('ix_portfolio_account_owner_active', 'owner_id', 'is_active'),
    )


class PortfolioTrade(Base):
    """Executed trade events used as the source of truth for replay."""

    __tablename__ = 'portfolio_trades'

    id = Column(Integer, primary_key=True, autoincrement=True)
    account_id = Column(Integer, ForeignKey('portfolio_accounts.id'), nullable=False, index=True)
    trade_uid = Column(String(128))
    symbol = Column(String(16), nullable=False, index=True)
    market = Column(String(8), nullable=False, default='cn')
    currency = Column(String(8), nullable=False, default='CNY')
    trade_date = Column(Date, nullable=False, index=True)
    side = Column(String(8), nullable=False)  # buy/sell
    quantity = Column(Float, nullable=False)
    price = Column(Float, nullable=False)
    fee = Column(Float, default=0.0)
    tax = Column(Float, default=0.0)
    note = Column(String(255))
    dedup_hash = Column(String(64), index=True)
    created_at = Column(DateTime, default=datetime.now, index=True)

    __table_args__ = (
        UniqueConstraint('account_id', 'trade_uid', name='uix_portfolio_trade_uid'),
        UniqueConstraint('account_id', 'dedup_hash', name='uix_portfolio_trade_dedup_hash'),
        Index('ix_portfolio_trade_account_date', 'account_id', 'trade_date'),
    )


class PortfolioCashLedger(Base):
    """Cash in/out events."""

    __tablename__ = 'portfolio_cash_ledger'

    id = Column(Integer, primary_key=True, autoincrement=True)
    account_id = Column(Integer, ForeignKey('portfolio_accounts.id'), nullable=False, index=True)
    event_date = Column(Date, nullable=False, index=True)
    direction = Column(String(8), nullable=False)  # in/out
    amount = Column(Float, nullable=False)
    currency = Column(String(8), nullable=False, default='CNY')
    note = Column(String(255))
    created_at = Column(DateTime, default=datetime.now, index=True)

    __table_args__ = (
        Index('ix_portfolio_cash_account_date', 'account_id', 'event_date'),
    )


class PortfolioCorporateAction(Base):
    """Corporate actions that impact cash or share quantity."""

    __tablename__ = 'portfolio_corporate_actions'

    id = Column(Integer, primary_key=True, autoincrement=True)
    account_id = Column(Integer, ForeignKey('portfolio_accounts.id'), nullable=False, index=True)
    symbol = Column(String(16), nullable=False, index=True)
    market = Column(String(8), nullable=False, default='cn')
    currency = Column(String(8), nullable=False, default='CNY')
    effective_date = Column(Date, nullable=False, index=True)
    action_type = Column(String(24), nullable=False)  # cash_dividend/split_adjustment
    cash_dividend_per_share = Column(Float)
    split_ratio = Column(Float)
    note = Column(String(255))
    created_at = Column(DateTime, default=datetime.now, index=True)

    __table_args__ = (
        Index('ix_portfolio_ca_account_date', 'account_id', 'effective_date'),
    )


class PortfolioPosition(Base):
    """Latest replayed position snapshot for each symbol in one account."""

    __tablename__ = 'portfolio_positions'

    id = Column(Integer, primary_key=True, autoincrement=True)
    account_id = Column(Integer, ForeignKey('portfolio_accounts.id'), nullable=False, index=True)
    cost_method = Column(String(8), nullable=False, default='fifo')
    symbol = Column(String(16), nullable=False, index=True)
    market = Column(String(8), nullable=False, default='cn')
    currency = Column(String(8), nullable=False, default='CNY')
    quantity = Column(Float, nullable=False, default=0.0)
    avg_cost = Column(Float, nullable=False, default=0.0)
    total_cost = Column(Float, nullable=False, default=0.0)
    last_price = Column(Float, nullable=False, default=0.0)
    market_value_base = Column(Float, nullable=False, default=0.0)
    unrealized_pnl_base = Column(Float, nullable=False, default=0.0)
    valuation_currency = Column(String(8), nullable=False, default='CNY')
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now, index=True)

    __table_args__ = (
        UniqueConstraint(
            'account_id',
            'symbol',
            'market',
            'currency',
            'cost_method',
            name='uix_portfolio_position_account_symbol_market_currency',
        ),
    )


class PortfolioPositionLot(Base):
    """Lot-level remaining quantities used by FIFO replay."""

    __tablename__ = 'portfolio_position_lots'

    id = Column(Integer, primary_key=True, autoincrement=True)
    account_id = Column(Integer, ForeignKey('portfolio_accounts.id'), nullable=False, index=True)
    cost_method = Column(String(8), nullable=False, default='fifo')
    symbol = Column(String(16), nullable=False, index=True)
    market = Column(String(8), nullable=False, default='cn')
    currency = Column(String(8), nullable=False, default='CNY')
    open_date = Column(Date, nullable=False, index=True)
    remaining_quantity = Column(Float, nullable=False, default=0.0)
    unit_cost = Column(Float, nullable=False, default=0.0)
    source_trade_id = Column(Integer, ForeignKey('portfolio_trades.id'))
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now, index=True)

    __table_args__ = (
        Index('ix_portfolio_lot_account_symbol', 'account_id', 'symbol'),
    )


class PortfolioDailySnapshot(Base):
    """Daily account snapshot generated by read-time replay."""

    __tablename__ = 'portfolio_daily_snapshots'

    id = Column(Integer, primary_key=True, autoincrement=True)
    account_id = Column(Integer, ForeignKey('portfolio_accounts.id'), nullable=False, index=True)
    snapshot_date = Column(Date, nullable=False, index=True)
    cost_method = Column(String(8), nullable=False, default='fifo')  # fifo/avg
    base_currency = Column(String(8), nullable=False, default='CNY')
    total_cash = Column(Float, nullable=False, default=0.0)
    total_market_value = Column(Float, nullable=False, default=0.0)
    total_equity = Column(Float, nullable=False, default=0.0)
    unrealized_pnl = Column(Float, nullable=False, default=0.0)
    realized_pnl = Column(Float, nullable=False, default=0.0)
    fee_total = Column(Float, nullable=False, default=0.0)
    tax_total = Column(Float, nullable=False, default=0.0)
    fx_stale = Column(Boolean, nullable=False, default=False)
    payload = Column(Text)
    created_at = Column(DateTime, default=datetime.now, index=True)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now)

    __table_args__ = (
        UniqueConstraint(
            'account_id',
            'snapshot_date',
            'cost_method',
            name='uix_portfolio_snapshot_account_date_method',
        ),
    )


class PortfolioFxRate(Base):
    """Cached FX rates used for cross-currency portfolio conversion."""

    __tablename__ = 'portfolio_fx_rates'

    id = Column(Integer, primary_key=True, autoincrement=True)
    from_currency = Column(String(8), nullable=False, index=True)
    to_currency = Column(String(8), nullable=False, index=True)
    rate_date = Column(Date, nullable=False, index=True)
    rate = Column(Float, nullable=False)
    source = Column(String(32), nullable=False, default='manual')
    is_stale = Column(Boolean, nullable=False, default=False)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now)

    __table_args__ = (
        UniqueConstraint(
            'from_currency',
            'to_currency',
            'rate_date',
            name='uix_portfolio_fx_pair_date',
        ),
    )


class ConversationMessage(Base):
    """
    Agent 对话历史记录表
    """
    __tablename__ = 'conversation_messages'

    id = Column(Integer, primary_key=True, autoincrement=True)
    session_id = Column(String(100), index=True, nullable=False)
    role = Column(String(20), nullable=False)  # user, assistant, system
    content = Column(Text, nullable=False)
    created_at = Column(DateTime, default=datetime.now, index=True)


class ConversationSessionState(Base):
    """Persisted user selections for an Agent chat session."""

    __tablename__ = 'conversation_session_states'

    session_id = Column(String(100), primary_key=True)
    selected_skill_ids_json = Column(Text, nullable=False)
    created_at = Column(DateTime, default=datetime.now, nullable=False)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now, nullable=False)


class ConversationMessageMetadata(Base):
    """Structured metadata for one persisted Agent chat message."""

    __tablename__ = 'conversation_message_metadata'

    message_id = Column(Integer, primary_key=True)
    session_id = Column(String(100), index=True, nullable=False)
    metadata_json = Column(Text, nullable=False)
    created_at = Column(DateTime, default=datetime.now, nullable=False)


class AgentUserMemory(Base):
    """User-maintained long-term preferences and common context for Ask-stock."""

    __tablename__ = 'agent_user_memories'

    id = Column(Integer, primary_key=True, autoincrement=True)
    category = Column(String(20), nullable=False, default='preference', index=True)
    content = Column(Text, nullable=False)
    created_at = Column(DateTime, default=datetime.now, nullable=False)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now, nullable=False)


class AgentMessageFeedback(Base):
    """Thumbs up/down feedback and failure attribution for one assistant message."""

    __tablename__ = 'agent_message_feedback'

    message_id = Column(Integer, primary_key=True)
    session_id = Column(String(100), index=True, nullable=False)
    rating = Column(String(10), nullable=False)
    reason_code = Column(String(40), nullable=True)
    comment = Column(Text, nullable=True)
    created_at = Column(DateTime, default=datetime.now, nullable=False)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now, nullable=False)


class ConversationSessionMeta(Base):
    """Per-session UI state: active stock, custom title and pinned flag."""

    __tablename__ = 'conversation_session_meta'

    session_id = Column(String(100), primary_key=True)
    active_stock_code = Column(String(40), nullable=True)
    active_stock_name = Column(String(120), nullable=True)
    custom_title = Column(String(200), nullable=True)
    pinned = Column(Boolean, nullable=False, default=False)
    created_at = Column(DateTime, default=datetime.now, nullable=False)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now, nullable=False)


class ProactiveBriefRun(Base):
    """One generated proactive brief slot; the unique key makes it idempotent."""

    __tablename__ = 'proactive_brief_runs'

    id = Column(Integer, primary_key=True, autoincrement=True)
    brief_date = Column(String(10), index=True, nullable=False)
    slot = Column(String(20), nullable=False)
    session_id = Column(String(100), nullable=False)
    message_id = Column(Integer, nullable=True)
    created_at = Column(DateTime, default=datetime.now, nullable=False)

    __table_args__ = (
        UniqueConstraint('brief_date', 'slot', name='uix_proactive_brief_date_slot'),
    )


class EventAgentRun(Base):
    """One processed event-driven Agent analysis; event_key makes it idempotent."""

    __tablename__ = 'event_agent_runs'

    id = Column(Integer, primary_key=True, autoincrement=True)
    event_key = Column(String(200), unique=True, index=True, nullable=False)
    stock_code = Column(String(30), nullable=False)
    event_type = Column(String(40), nullable=False)
    message_id = Column(Integer, nullable=True)
    created_at = Column(DateTime, default=datetime.now, nullable=False)


class ProactiveMessage(Base):
    """Proactive assistant message kept out of normal chat sessions."""

    __tablename__ = 'proactive_messages'

    id = Column(Integer, primary_key=True, autoincrement=True)
    message_type = Column(String(30), index=True, nullable=False)
    title = Column(String(200), nullable=False)
    content = Column(Text, nullable=False)
    legacy_key = Column(String(80), unique=True, nullable=True)
    created_at = Column(DateTime, default=datetime.now, index=True, nullable=False)


class ProactiveInboxRead(Base):
    """Server-side read marker for one proactive assistant message."""

    __tablename__ = 'proactive_inbox_reads'

    message_id = Column(Integer, primary_key=True)
    read_at = Column(DateTime, default=datetime.now, nullable=False)


class ScheduledTask(Base):
    """User-defined recurring task shown on the scheduled-task calendar."""

    __tablename__ = 'scheduled_tasks'

    id = Column(Integer, primary_key=True, autoincrement=True)
    name = Column(String(120), nullable=False)
    task_type = Column(String(30), index=True, nullable=False)
    payload = Column(Text, nullable=False, default='{}')
    weekdays = Column(String(40), nullable=False, default='[0,1,2,3,4,5,6]')
    time_of_day = Column(String(5), nullable=False)
    enabled = Column(Boolean, default=True, nullable=False, index=True)
    trading_day_only = Column(Boolean, default=True, nullable=False)
    schedule_mode = Column(String(16), default='fixed', nullable=False)
    interval_minutes = Column(Integer, nullable=True)
    next_run_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=datetime.now, nullable=False)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now, nullable=False)
    last_run_at = Column(DateTime, nullable=True)
    last_status = Column(String(20), nullable=True)
    last_message = Column(Text, nullable=True)


class ScheduledTaskRun(Base):
    """One execution receipt for a scheduled task."""

    __tablename__ = 'scheduled_task_runs'

    id = Column(Integer, primary_key=True, autoincrement=True)
    task_id = Column(Integer, index=True, nullable=False)
    slot_key = Column(String(80), unique=True, nullable=True)
    trigger_source = Column(String(16), nullable=False, default='schedule')
    status = Column(String(20), nullable=False)
    message = Column(Text, nullable=True)
    scheduled_for = Column(DateTime, nullable=True, index=True)
    task_queue_id = Column(String(64), nullable=True)
    summary_json = Column(Text, nullable=True)
    created_at = Column(DateTime, default=datetime.now, index=True, nullable=False)
    finished_at = Column(DateTime, nullable=True)


class MonitorPlanStateRecord(Base):
    """Per-condition/target cooldown state for natural-language monitor plans."""

    __tablename__ = 'monitor_plan_states'

    id = Column(Integer, primary_key=True, autoincrement=True)
    task_id = Column(Integer, index=True, nullable=False)
    condition_key = Column(String(128), nullable=False)
    target = Column(String(64), nullable=False, index=True)
    last_triggered_at = Column(DateTime, nullable=True)
    cooldown_until = Column(DateTime, nullable=True, index=True)
    last_status = Column(String(20), nullable=True)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now, nullable=False)

    __table_args__ = (
        UniqueConstraint(
            'task_id', 'condition_key', 'target',
            name='uix_monitor_plan_state_task_condition_target',
        ),
    )


class ConversationSummary(Base):
    """Rolling summary for visible Agent chat history."""

    __tablename__ = 'conversation_summaries'

    id = Column(Integer, primary_key=True, autoincrement=True)
    session_id = Column(String(100), nullable=False, unique=True, index=True)
    summary = Column(Text, nullable=False)
    covered_message_id = Column(Integer, nullable=False, default=0)
    source_message_count = Column(Integer, nullable=False, default=0)
    estimated_tokens = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime, default=datetime.now, index=True)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now, index=True)


class AgentProviderTurn(Base):
    """Provider protocol trace required for thinking/tool-call roundtrip."""

    __tablename__ = 'agent_provider_turns'

    id = Column(Integer, primary_key=True, autoincrement=True)
    session_id = Column(String(100), nullable=False, index=True)
    run_id = Column(String(64), nullable=False, index=True)
    provider = Column(String(64), nullable=False, index=True)
    model = Column(String(160), nullable=False, index=True)
    anchor_user_message_id = Column(Integer, nullable=False, index=True)
    anchor_assistant_message_id = Column(Integer, nullable=False, index=True)
    messages_json = Column(Text, nullable=False)
    contains_reasoning = Column(Boolean, nullable=False, default=False)
    contains_tool_calls = Column(Boolean, nullable=False, default=False)
    contains_thinking_blocks = Column(Boolean, nullable=False, default=False)
    must_roundtrip = Column(Boolean, nullable=False, default=False, index=True)
    estimated_tokens = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime, default=datetime.now, index=True)

    __table_args__ = (
        Index('ix_agent_provider_turn_bucket', 'session_id', 'provider', 'model', 'must_roundtrip'),
    )


class LLMUsage(Base):
    """One row per litellm.completion() call — token-usage audit log."""

    __tablename__ = 'llm_usage'

    id = Column(Integer, primary_key=True, autoincrement=True)
    # 'analysis' | 'agent' | 'market_review'
    call_type = Column(String(32), nullable=False, index=True)
    model = Column(String(128), nullable=False)
    stock_code = Column(String(16), nullable=True)
    provider = Column(String(64), nullable=True)
    prompt_tokens = Column(Integer, nullable=False, default=0)
    completion_tokens = Column(Integer, nullable=False, default=0)
    total_tokens = Column(Integer, nullable=False, default=0)

    # Sanitized provider usage snapshot; raw prompts, messages, headers, and
    # tokenizer free-text fields are intentionally not persisted here.
    provider_usage_json = Column(Text, nullable=True)
    provider_usage_schema_name = Column(String(64), nullable=True)
    provider_usage_schema_version = Column(String(32), nullable=True)
    provider_usage_observed_at = Column(String(32), nullable=True)

    # Normalized telemetry values are derived from provider usage and may stay
    # NULL when the provider payload is absent or explicitly invalid.
    normalized_prompt_tokens = Column(Integer, nullable=True)
    normalized_completion_tokens = Column(Integer, nullable=True)
    normalized_total_tokens = Column(Integer, nullable=True)
    normalized_cache_read_tokens = Column(Integer, nullable=True)
    normalized_cache_write_tokens = Column(Integer, nullable=True)
    normalized_cache_miss_tokens = Column(Integer, nullable=True)
    normalized_uncached_input_tokens = Column(Integer, nullable=True)
    normalized_cache_eligible_input_tokens = Column(Integer, nullable=True)
    normalized_cache_hit_ratio = Column(Float, nullable=True)
    normalized_cache_write_ratio = Column(Float, nullable=True)
    cache_capability = Column(String(32), nullable=True)
    cache_eligibility = Column(String(32), nullable=True)
    cache_observation = Column(String(32), nullable=True)
    estimated_prefix_tokens = Column(Integer, nullable=True)
    provider_reported_prompt_tokens = Column(Integer, nullable=True)
    provider_reported_cached_tokens = Column(Integer, nullable=True)
    provider_min_cache_tokens = Column(Integer, nullable=True)
    eligibility_confidence = Column(String(32), nullable=True)

    # Kept nullable for schema compatibility; new writes do not store provider
    # or proxy tokenizer free-text values.
    tokenizer_name = Column(String(128), nullable=True)
    tokenizer_version = Column(String(64), nullable=True)

    # HMAC fingerprints let deployments compare message shapes without storing
    # raw prompt/message content.
    messages_hmac = Column(String(64), nullable=True)
    system_message_hmac = Column(String(64), nullable=True)
    user_message_hmac = Column(String(64), nullable=True)
    hmac_key_version = Column(String(64), nullable=True)
    hmac_domain = Column(String(32), nullable=True)
    hash_scope = Column(String(32), nullable=True)

    # P0.5a internal legacy message stability audit. These diagnostics are
    # stored locally only and are not returned by public usage APIs.
    language = Column(String(16), nullable=True)
    market_group = Column(String(16), nullable=True)
    analysis_mode = Column(String(64), nullable=True)
    legacy_prompt_mode = Column(String(32), nullable=True)
    skill_config_hmac = Column(String(64), nullable=True)
    transport = Column(String(64), nullable=True)
    message_count = Column(Integer, nullable=True)
    estimated_total_prompt_tokens = Column(Integer, nullable=True)
    approx_common_prefix_chars = Column(Integer, nullable=True)
    approx_common_prefix_tokens = Column(Integer, nullable=True)
    known_dynamic_marker_positions = Column(Text, nullable=True)
    called_at = Column(DateTime, default=datetime.now, index=True)


_LLM_USAGE_TELEMETRY_COLUMN_SQL: Dict[str, str] = {
    "provider_usage_json": "TEXT",
    "provider": "VARCHAR(64)",
    "provider_usage_schema_name": "VARCHAR(64)",
    "provider_usage_schema_version": "VARCHAR(32)",
    "provider_usage_observed_at": "VARCHAR(32)",
    "normalized_prompt_tokens": "INTEGER",
    "normalized_completion_tokens": "INTEGER",
    "normalized_total_tokens": "INTEGER",
    "normalized_cache_read_tokens": "INTEGER",
    "normalized_cache_write_tokens": "INTEGER",
    "normalized_cache_miss_tokens": "INTEGER",
    "normalized_uncached_input_tokens": "INTEGER",
    "normalized_cache_eligible_input_tokens": "INTEGER",
    "normalized_cache_hit_ratio": "FLOAT",
    "normalized_cache_write_ratio": "FLOAT",
    "cache_capability": "VARCHAR(32)",
    "cache_eligibility": "VARCHAR(32)",
    "cache_observation": "VARCHAR(32)",
    "estimated_prefix_tokens": "INTEGER",
    "provider_reported_prompt_tokens": "INTEGER",
    "provider_reported_cached_tokens": "INTEGER",
    "provider_min_cache_tokens": "INTEGER",
    "eligibility_confidence": "VARCHAR(32)",
    "tokenizer_name": "VARCHAR(128)",
    "tokenizer_version": "VARCHAR(64)",
    "messages_hmac": "VARCHAR(64)",
    "system_message_hmac": "VARCHAR(64)",
    "user_message_hmac": "VARCHAR(64)",
    "hmac_key_version": "VARCHAR(64)",
    "hmac_domain": "VARCHAR(32)",
    "hash_scope": "VARCHAR(32)",
    "language": "VARCHAR(16)",
    "market_group": "VARCHAR(16)",
    "analysis_mode": "VARCHAR(64)",
    "legacy_prompt_mode": "VARCHAR(32)",
    "skill_config_hmac": "VARCHAR(64)",
    "transport": "VARCHAR(64)",
    "message_count": "INTEGER",
    "estimated_total_prompt_tokens": "INTEGER",
    "approx_common_prefix_chars": "INTEGER",
    "approx_common_prefix_tokens": "INTEGER",
    "known_dynamic_marker_positions": "TEXT",
}
_LLM_USAGE_INTEGER_TELEMETRY_COLUMNS = {
    column
    for column, column_type in _LLM_USAGE_TELEMETRY_COLUMN_SQL.items()
    if column_type == "INTEGER"
}
_LLM_USAGE_DROPPED_FREE_TEXT_COLUMNS = {"tokenizer_name", "tokenizer_version"}
_LLM_PROMPT_CACHE_TELEMETRY_DISABLED_ATTR = "prompt_cache_telemetry_disabled"
_LLM_PROMPT_CACHE_TELEMETRY_COLUMNS = {
    "provider_usage_json",
    "provider_usage_schema_name",
    "provider_usage_schema_version",
    "provider_usage_observed_at",
    "normalized_cache_read_tokens",
    "normalized_cache_write_tokens",
    "normalized_cache_miss_tokens",
    "normalized_uncached_input_tokens",
    "normalized_cache_eligible_input_tokens",
    "normalized_cache_hit_ratio",
    "normalized_cache_write_ratio",
    "cache_capability",
    "cache_eligibility",
    "cache_observation",
    "estimated_prefix_tokens",
    "provider_reported_cached_tokens",
    "provider_min_cache_tokens",
    "eligibility_confidence",
}


class AlertRuleRecord(Base):
    """Persisted alert rule managed through the Alert API."""

    __tablename__ = 'alert_rules'

    id = Column(Integer, primary_key=True, autoincrement=True)
    name = Column(String(64), nullable=False)
    target_scope = Column(String(32), nullable=False, default='single_symbol', index=True)
    target = Column(String(64), nullable=False, index=True)
    alert_type = Column(String(32), nullable=False, index=True)
    parameters = Column(Text, nullable=False, default='{}')
    severity = Column(String(16), nullable=False, default='warning', index=True)
    enabled = Column(Boolean, nullable=False, default=True, index=True)
    source = Column(String(16), nullable=False, default='api', index=True)
    cooldown_policy = Column(Text)
    notification_policy = Column(Text)
    created_at = Column(DateTime, default=datetime.now, index=True)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now, index=True)

    __table_args__ = (
        Index('ix_alert_rule_type_target', 'alert_type', 'target'),
    )


class AlertTriggerRecord(Base):
    """Alert trigger history row.

    P1 exposes read APIs and table shape; runtime writer integration lands in
    later phases.
    """

    __tablename__ = 'alert_triggers'

    id = Column(Integer, primary_key=True, autoincrement=True)
    rule_id = Column(Integer, index=True)
    target = Column(String(64), nullable=False, index=True)
    observed_value = Column(Float)
    threshold = Column(Float)
    reason = Column(Text)
    data_source = Column(String(64))
    data_timestamp = Column(DateTime, index=True)
    triggered_at = Column(DateTime, default=datetime.now, index=True)
    status = Column(String(16), nullable=False, default='triggered', index=True)
    diagnostics = Column(Text)

    __table_args__ = (
        Index('ix_alert_trigger_rule_time', 'rule_id', 'triggered_at'),
    )


class AlertNotificationRecord(Base):
    """Notification attempt row for alert triggers.

    P1 exposes read APIs and table shape; runtime writer integration lands in
    later phases.
    """

    __tablename__ = 'alert_notifications'

    id = Column(Integer, primary_key=True, autoincrement=True)
    trigger_id = Column(Integer, index=True)
    channel = Column(String(32), nullable=False, index=True)
    attempt = Column(Integer, nullable=False, default=1)
    success = Column(Boolean, nullable=False, default=False, index=True)
    error_code = Column(String(64))
    retryable = Column(Boolean, nullable=False, default=False)
    latency_ms = Column(Integer)
    diagnostics = Column(Text)
    created_at = Column(DateTime, default=datetime.now, index=True)

    __table_args__ = (
        Index('ix_alert_notification_trigger_channel', 'trigger_id', 'channel'),
    )


class NotificationDeliveryRecord(Base):
    """Generic notification delivery attempt row (non-alert routes).

    Covers report / system_error / legacy route_type=None sends, which today
    have NO persisted receipt. Alert routes (alert/event) remain in
    ``alert_notifications`` owned by ``AlertService.repo``.
    """

    __tablename__ = 'notification_deliveries'

    id = Column(Integer, primary_key=True, autoincrement=True)
    route_type = Column(String(32), nullable=False, default='default', index=True)
    channel = Column(String(32), nullable=False, index=True)
    attempt = Column(Integer, nullable=False, default=1)
    success = Column(Boolean, nullable=False, default=False, index=True)
    error_code = Column(String(64))
    retryable = Column(Boolean, nullable=False, default=False)
    latency_ms = Column(Integer)
    diagnostics = Column(Text)
    created_at = Column(DateTime, default=datetime.now, index=True)

    __table_args__ = (
        Index('ix_notification_delivery_route_channel_time', 'route_type', 'channel', 'created_at'),
    )


class DataQualityDiscrepancyRecord(Base):
    """Cross-source reconciliation discrepancy row.

    Captures a data-quality anomaly detected when the chosen primary source's
    value disagrees with an alternate source beyond the configured threshold
    (price diff / trade-date mismatch / missing field). Purely observational:
    never mutates the chosen value or the source-priority selection.
    """

    __tablename__ = 'data_quality_discrepancies'

    id = Column(Integer, primary_key=True, autoincrement=True)
    market = Column(String(16), nullable=False, index=True)
    stock_code = Column(String(32), nullable=False, index=True)
    issue_type = Column(String(32), nullable=False, index=True)
    primary_source = Column(String(32), default=None)
    secondary_source = Column(String(32), default=None)
    primary_price = Column(Float)
    secondary_price = Column(Float)
    price_diff_pct = Column(Float)
    primary_ts = Column(String(32))
    secondary_ts = Column(String(32))
    detail = Column(Text)
    created_at = Column(DateTime, default=datetime.now, index=True)

    __table_args__ = (
        Index('ix_data_quality_discrepancy_mkt_code_issue_time', 'market', 'stock_code', 'issue_type', 'created_at'),
    )


class AlertCooldownRecord(Base):
    """Persisted alert cooldown state for DB-managed alert rules."""

    __tablename__ = 'alert_cooldowns'

    id = Column(Integer, primary_key=True, autoincrement=True)
    rule_id = Column(Integer, index=True)
    # Reserved for future non-DB/expanded-scope rules; P4 queries by rule_id.
    rule_key = Column(String(255), index=True)
    target = Column(String(64), nullable=False, index=True)
    severity = Column(String(16), nullable=False, default='warning', index=True)
    last_triggered_at = Column(DateTime, index=True)
    cooldown_until = Column(DateTime, index=True)
    reason = Column(Text)
    state = Column(String(16), nullable=False, default='active', index=True)
    updated_at = Column(DateTime, default=datetime.now, onupdate=datetime.now, index=True)

    __table_args__ = (
        UniqueConstraint('rule_id', 'target', 'severity', name='uix_alert_cooldown_rule_target_severity'),
    )


class DecisionSignalRecord(Base):
    """Persisted AI decision signal asset for Issue #1390 P1."""

    __tablename__ = 'decision_signals'

    id = Column(Integer, primary_key=True, autoincrement=True)
    stock_code = Column(String(16), nullable=False, index=True)
    stock_name = Column(String(64))
    market = Column(String(8), nullable=False, index=True)
    source_type = Column(String(32), nullable=False, index=True)
    source_agent = Column(String(64))
    source_report_id = Column(Integer, index=True)
    trace_id = Column(String(64), index=True)
    decision_profile = Column(String(16), index=True)
    market_phase = Column(String(24), index=True)
    trigger_source = Column(String(64), nullable=False, index=True)
    action = Column(String(16), nullable=False, index=True)
    action_label = Column(String(32))
    confidence = Column(Float)
    score = Column(Integer)
    horizon = Column(String(16), index=True)
    entry_low = Column(Float)
    entry_high = Column(Float)
    stop_loss = Column(Float)
    target_price = Column(Float)
    invalidation = Column(Text)
    watch_conditions = Column(Text)
    reason = Column(Text)
    risk_summary = Column(Text)
    catalyst_summary = Column(Text)
    evidence_json = Column(Text)
    data_quality_summary_json = Column(Text)
    plan_quality = Column(String(16), nullable=False, default='unknown', index=True)
    status = Column(String(16), nullable=False, default='active', index=True)
    expires_at = Column(DateTime, index=True)
    created_at = Column(DateTime, default=utc_naive_now, index=True)
    updated_at = Column(DateTime, default=utc_naive_now, onupdate=utc_naive_now, index=True)
    metadata_json = Column(Text)

    __table_args__ = (
        Index('ix_decision_signal_stock_status_time', 'stock_code', 'status', 'created_at'),
        Index('ix_decision_signal_market_status_time', 'market', 'status', 'created_at'),
        Index(
            'ix_decision_signal_report_type_market_stock_action_horizon_phase',
            'source_report_id',
            'source_type',
            'market',
            'stock_code',
            'action',
            'horizon',
            'market_phase',
        ),
        Index(
            'ix_decision_signal_trace_type_market_stock_action_horizon_phase',
            'trace_id',
            'source_type',
            'market',
            'stock_code',
            'action',
            'horizon',
            'market_phase',
        ),
        Index(
            'ix_decision_signal_report_type_market_stock_profile_action_horizon_phase',
            'source_report_id',
            'source_type',
            'market',
            'stock_code',
            'decision_profile',
            'action',
            'horizon',
            'market_phase',
        ),
        Index(
            'ix_decision_signal_trace_type_market_stock_profile_action_horizon_phase',
            'trace_id',
            'source_type',
            'market',
            'stock_code',
            'decision_profile',
            'action',
            'horizon',
            'market_phase',
        ),
        Index(
            'ix_decision_signal_market_stock_profile_created',
            'market',
            'stock_code',
            'decision_profile',
            'created_at',
        ),
        # SQLite 默认的 INTEGER PRIMARY KEY 会复用被删除行释放的 id：历史删除会连带
        # 删掉 decision_signals 后，新信号可能拿到旧 id，让按 id 关联的消费记录
        # （paper_signals）把新信号误判成「已处理」。这里给到 AUTOINCREMENT，保证 id
        # 单调不复用。注意：该参数只影响新建库；已存在的库表结构不重建（老库靠
        # delete_history 的级联清理 + paper 侧 action 兜底校验保持正确）。
        {'sqlite_autoincrement': True},
    )


class DecisionSignalOutcomeRecord(Base):
    """Signal-level forward outcome for Issue #1390 P5."""

    __tablename__ = 'decision_signal_outcomes'

    id = Column(Integer, primary_key=True, autoincrement=True)
    signal_id = Column(Integer, nullable=False, index=True)
    horizon = Column(String(16), nullable=False, index=True)
    engine_version = Column(String(32), nullable=False, index=True)
    eval_status = Column(String(24), nullable=False, default='unable', index=True)
    outcome = Column(String(16), index=True)
    direction_expected = Column(String(16), index=True)
    direction_correct = Column(Boolean)
    unable_reason = Column(String(64), index=True)
    anchor_date = Column(Date, index=True)
    eval_window_days = Column(Integer)
    start_price = Column(Float)
    end_close = Column(Float)
    max_high = Column(Float)
    min_low = Column(Float)
    stock_return_pct = Column(Float)

    # Benchmark components are additive columns on the same outcome row; they
    # never affect the stock hit/miss/neutral classification.
    benchmark_code = Column(String(32))
    benchmark_return_pct = Column(Float)
    excess_return_pct = Column(Float)
    benchmark_status = Column(String(24))
    benchmark_checked_at = Column(DateTime)

    action = Column(String(16), index=True)
    market = Column(String(8), index=True)
    market_phase = Column(String(24), index=True)
    source_type = Column(String(32), index=True)
    source_agent = Column(String(64), index=True)
    plan_quality = Column(String(16), index=True)
    data_quality_level = Column(String(24), index=True)
    holding_state = Column(String(16), nullable=False, default='unknown', index=True)

    created_at = Column(DateTime, default=utc_naive_now, index=True)
    updated_at = Column(DateTime, default=utc_naive_now, onupdate=utc_naive_now, index=True)

    __table_args__ = (
        UniqueConstraint('signal_id', 'horizon', 'engine_version', name='uix_decision_signal_outcome_key'),
        Index('ix_decision_signal_outcome_stats_action', 'engine_version', 'action', 'horizon'),
        Index('ix_decision_signal_outcome_stats_market', 'engine_version', 'market', 'horizon'),
        Index(
            'ix_decision_signal_outcome_benchmark_backlog',
            'engine_version',
            'benchmark_status',
            'benchmark_checked_at',
        ),
    )


class FundNavReviewRecord(Base):
    """Forward NAV review for one fund check anchor and horizon.

    Fund checks are deterministic NAV health checks and never produce decision
    signals. Each check records its latest NAV as an anchor; the scheduler later
    evaluates the 22/66/126/252nd NAV record after that anchor, matching the
    existing ``compute_metrics`` windows.
    """

    __tablename__ = 'fund_nav_reviews'

    id = Column(Integer, primary_key=True, autoincrement=True)
    fund_code = Column(String(16), nullable=False, index=True)
    fund_name = Column(String(128), nullable=False, default='')
    horizon = Column(String(4), nullable=False, index=True)
    engine_version = Column(String(32), nullable=False, default='fund-nav-v1', index=True)

    anchor_date = Column(Date, nullable=False, index=True)
    anchor_nav = Column(Float, nullable=False)
    due_date = Column(Date, nullable=False, index=True)

    eval_status = Column(String(16), nullable=False, default='pending', index=True)
    unable_reason = Column(String(64), index=True)
    eval_date = Column(Date)
    eval_nav = Column(Float)
    nav_return_pct = Column(Float)
    max_drawdown_pct = Column(Float)
    eval_window_records = Column(Integer)

    analysis_history_id = Column(Integer, index=True)
    anchor_source = Column(String(16), nullable=False, default='pipeline', index=True)

    attempts = Column(Integer, nullable=False, default=0)
    last_error = Column(String(64))
    checked_at = Column(DateTime, index=True)
    evaluated_at = Column(DateTime)

    # Restored metrics (phase 2). Kept nullable so v1 rows remain readable.
    anchor_acc_nav = Column(Float)
    eval_acc_nav = Column(Float)
    acc_nav_return_pct = Column(Float)
    acc_max_drawdown_pct = Column(Float)
    restored_return_pct = Column(Float)
    restored_max_drawdown_pct = Column(Float)
    restored_basis = Column(String(24), index=True)
    restored_reason = Column(String(48))
    restored_events = Column(Integer)
    restored_checked_at = Column(DateTime, index=True)

    created_at = Column(DateTime, default=utc_naive_now, index=True)
    updated_at = Column(DateTime, default=utc_naive_now, onupdate=utc_naive_now, index=True)

    __table_args__ = (
        UniqueConstraint(
            'fund_code', 'anchor_date', 'horizon', 'engine_version',
            name='uix_fund_nav_review_key',
        ),
        CheckConstraint(
            "horizon IN ('1m', '3m', '6m', '1y')",
            name='ck_fund_nav_review_horizon',
        ),
        CheckConstraint(
            "eval_status IN ('pending', 'evaluated', 'unable')",
            name='ck_fund_nav_review_status',
        ),
        Index(
            'ix_fund_nav_review_due',
            'engine_version', 'eval_status', 'due_date', 'checked_at',
        ),
        Index(
            'ix_fund_nav_review_stats',
            'engine_version', 'horizon', 'eval_status',
        ),
        Index(
            'ix_fund_nav_review_restore_backlog',
            'engine_version', 'eval_status', 'restored_checked_at',
        ),
    )


class DecisionSignalFeedbackRecord(Base):
    """Latest user feedback for a decision signal."""

    __tablename__ = 'decision_signal_feedback'

    id = Column(Integer, primary_key=True, autoincrement=True)
    signal_id = Column(Integer, nullable=False, unique=True, index=True)
    feedback_value = Column(String(16), nullable=False, index=True)
    reason_code = Column(String(64), index=True)
    note = Column(Text)
    source = Column(String(16), nullable=False, default='api', index=True)
    created_at = Column(DateTime, default=utc_naive_now, index=True)
    updated_at = Column(DateTime, default=utc_naive_now, onupdate=utc_naive_now, index=True)


class SkillOpinionSampleRecord(Base):
    """Immutable, low-sensitivity skill opinion sample for Issue #1904 P2 PR1."""

    __tablename__ = 'skill_opinion_samples'

    id = Column(Integer, primary_key=True, autoincrement=True)
    analysis_history_id = Column(
        Integer,
        ForeignKey('analysis_history.id'),
        nullable=False,
        index=True,
    )
    stock_code = Column(String(16), nullable=False, index=True)
    skill_id = Column(String(128), nullable=False, index=True)
    skill_version = Column(String(64), index=True)
    signal = Column(String(16), nullable=False, index=True)
    confidence = Column(Float, nullable=False)
    horizon = Column(String(16), index=True)
    data_quality_level = Column(String(24), index=True)
    opinion_created_at = Column(DateTime, index=True)
    sample_schema_version = Column(String(32), nullable=False, index=True)
    created_at = Column(DateTime, default=utc_naive_now, index=True)

    __table_args__ = (
        UniqueConstraint(
            'analysis_history_id',
            'skill_id',
            'sample_schema_version',
            name='uix_skill_opinion_sample_key',
        ),
        Index(
            'ix_skill_opinion_sample_skill_horizon_created',
            'skill_id',
            'horizon',
            'created_at',
        ),
        Index(
            'ix_skill_opinion_sample_stock_created',
            'stock_code',
            'created_at',
        ),
    )


class SkillOpinionOutcomeRecord(Base):
    """Forward outcome for one immutable skill opinion sample and horizon."""

    __tablename__ = 'skill_opinion_outcomes'

    id = Column(Integer, primary_key=True, autoincrement=True)
    skill_opinion_sample_id = Column(
        Integer,
        ForeignKey('skill_opinion_samples.id', ondelete='CASCADE'),
        nullable=False,
        index=True,
    )
    horizon = Column(String(16), nullable=False, index=True)
    engine_version = Column(String(32), nullable=False, index=True)
    eval_status = Column(String(24), nullable=False, default='pending', index=True)
    outcome = Column(String(16), index=True)
    direction_correct = Column(Boolean)
    unable_reason = Column(String(64), index=True)
    analysis_date = Column(Date, index=True)
    start_trade_date = Column(Date, index=True)
    end_trade_date = Column(Date, index=True)
    start_price = Column(Float)
    end_close = Column(Float)
    stock_return_pct = Column(Float)
    directional_return_pct = Column(Float)
    created_at = Column(DateTime, default=utc_naive_now, index=True)
    updated_at = Column(DateTime, default=utc_naive_now, onupdate=utc_naive_now, index=True)

    __table_args__ = (
        UniqueConstraint(
            'skill_opinion_sample_id',
            'horizon',
            'engine_version',
            name='uix_skill_opinion_outcome_key',
        ),
        CheckConstraint(
            "horizon IN ('1d', '3d', '5d', '10d')",
            name='ck_skill_opinion_outcome_horizon',
        ),
        CheckConstraint(
            "eval_status IN ('pending', 'evaluated', 'observational', 'unable')",
            name='ck_skill_opinion_outcome_eval_status',
        ),
        CheckConstraint(
            "outcome IS NULL OR outcome IN ('hit', 'miss', 'observational')",
            name='ck_skill_opinion_outcome_value',
        ),
        CheckConstraint(
            "(eval_status IN ('pending', 'unable') "
            "AND outcome IS NULL "
            "AND direction_correct IS NULL "
            "AND directional_return_pct IS NULL) "
            "OR (eval_status = 'observational' "
            "AND outcome = 'observational' "
            "AND direction_correct IS NULL "
            "AND directional_return_pct IS NULL) "
            "OR (eval_status = 'evaluated' "
            "AND outcome IN ('hit', 'miss') "
            "AND direction_correct IS NOT NULL "
            "AND directional_return_pct IS NOT NULL)",
            name='ck_skill_opinion_outcome_state_fields',
        ),
        Index(
            'ix_skill_opinion_outcome_candidate',
            'engine_version',
            'eval_status',
            'updated_at',
        ),
        Index(
            'ix_skill_opinion_outcome_horizon_status',
            'engine_version',
            'horizon',
            'eval_status',
        ),
    )


class _DatabaseManagerMeta(type):
    """Serialize DatabaseManager construction across __new__ and __init__."""

    def __call__(cls, *args, **kwargs):
        with cls._init_lock:
            return super().__call__(*args, **kwargs)


class DatabaseManager(metaclass=_DatabaseManagerMeta):
    """
    数据库管理器 - 单例模式
    
    职责：
    1. 管理数据库连接池
    2. 提供 Session 上下文管理
    3. 封装数据存取操作
    """
    
    _instance: Optional['DatabaseManager'] = None
    _init_lock = threading.RLock()
    _initialized: bool = False
    
    def __new__(cls, *args, **kwargs):
        """单例模式实现"""
        if cls._instance is None:
            cls._instance = super().__new__(cls)
            cls._instance._initialized = False
        return cls._instance
    
    def __init__(self, db_url: Optional[str] = None):
        """
        初始化数据库管理器
        
        Args:
            db_url: 数据库连接 URL（可选，默认从配置读取）
        """
        if getattr(self, '_initialized', False):
            return

        created_engine = None

        try:
            config = get_config()
            if db_url is None:
                db_url = config.get_db_url()

            self._db_url = db_url
            self._sqlite_wal_enabled = config.sqlite_wal_enabled
            self._sqlite_busy_timeout_ms = config.sqlite_busy_timeout_ms
            self._sqlite_write_retry_max = config.sqlite_write_retry_max
            self._sqlite_write_retry_base_delay = config.sqlite_write_retry_base_delay

            engine_kwargs = {
                "echo": False,
                "pool_pre_ping": True,
            }
            if str(db_url).startswith("sqlite:") and self._sqlite_busy_timeout_ms > 0:
                engine_kwargs["connect_args"] = {
                    "timeout": self._sqlite_busy_timeout_ms / 1000,
                }

            # 创建数据库引擎
            created_engine = create_engine(
                db_url,
                **engine_kwargs,
            )
            self._engine = created_engine
            self._is_sqlite_engine = self._engine.url.get_backend_name() == 'sqlite'
            self._sqlite_file_db = self._is_sqlite_engine and self._is_file_sqlite_database()
            self._install_sqlite_pragma_handler()

            # 创建 Session 工厂
            self._SessionLocal = sessionmaker(
                bind=self._engine,
                autocommit=False,
                autoflush=False,
            )

            # 创建所有表
            Base.metadata.create_all(self._engine)
            self._ensure_proactive_message_legacy_key()
            self._ensure_llm_usage_telemetry_columns()
            self._ensure_paper_trade_fee_column()
            self._ensure_paper_position_realized_columns()
            self._ensure_decision_signal_outcome_benchmark_columns()
            self._ensure_fund_nav_review_restore_columns()
            self._ensure_scheduled_task_schedule_columns()
            self._ensure_scheduled_task_run_detail_columns()
            self._ensure_decision_signal_profile_schema()
            self._ensure_intelligence_item_scope_values()
            self._ensure_schema_migration_record()
            self._ensure_intelligence_items_unique_index()

            self._initialized = True
            self._migrate_legacy_proactive_messages()
            logger.info(f"数据库初始化完成: {db_url}")

            # 注册退出钩子，确保程序退出时关闭数据库连接
            atexit.register(DatabaseManager._cleanup_engine, self._engine)
        except Exception:
            self._initialized = False
            try:
                if created_engine is not None:
                    created_engine.dispose()
            except Exception as cleanup_exc:
                logger.warning("数据库初始化失败后的引擎清理也失败: %s", cleanup_exc)
            self._engine = None
            self._SessionLocal = None
            self.__class__._instance = None
            raise

    def _ensure_schema_migration_record(self) -> None:
        session = self._SessionLocal()
        values = {
            "version": CURRENT_SCHEMA_VERSION,
            "description": "Baseline schema created through SQLAlchemy metadata.create_all",
        }
        try:
            if self._is_sqlite_engine:
                statement = sqlite_insert(DatabaseSchemaMigration).values(**values)
                statement = statement.on_conflict_do_nothing(index_elements=["version"])
                session.execute(statement)
            else:
                session.execute(DatabaseSchemaMigration.__table__.insert().values(**values))
            session.commit()
        except IntegrityError:
            session.rollback()
            with self._SessionLocal() as verify_session:
                existing = verify_session.get(DatabaseSchemaMigration, CURRENT_SCHEMA_VERSION)
            if existing is None:
                raise
        except Exception:
            session.rollback()
            raise
        finally:
            session.close()

    def _ensure_scheduled_task_schedule_columns(self) -> None:
        """Add cycle-scheduling columns to existing SQLite scheduled_tasks tables."""
        if not self._is_sqlite_engine:
            return
        try:
            existing = {
                column["name"]
                for column in inspect(self._engine).get_columns(
                    ScheduledTask.__tablename__
                )
            }
        except Exception as exc:
            logger.warning(
                "[scheduled tasks] failed to inspect schedule columns; "
                "skipping best-effort SQLite schedule column backfill: %s",
                exc,
            )
            return

        column_sql = {
            "schedule_mode": "VARCHAR(16) NOT NULL DEFAULT 'fixed'",
            "interval_minutes": "INTEGER",
            "next_run_at": "DATETIME",
        }
        max_retries = self._sqlite_write_retry_max
        for column, column_type in column_sql.items():
            if column in existing:
                continue
            for attempt in range(max_retries + 1):
                try:
                    with self._engine.begin() as connection:
                        connection.exec_driver_sql(
                            f"ALTER TABLE {ScheduledTask.__tablename__} "
                            f"ADD COLUMN {column} {column_type}"
                        )
                    existing.add(column)
                    break
                except OperationalError as exc:
                    if self._is_sqlite_duplicate_column_error(exc, column):
                        existing.add(column)
                        break
                    if self._is_sqlite_locked_error(exc) and attempt < max_retries:
                        delay = self._sqlite_write_retry_base_delay * (2 ** attempt)
                        logger.warning(
                            "[scheduled tasks] SQLite schedule column backfill "
                            "locked, retrying: %s (%s/%s, %.2fs)",
                            exc,
                            attempt + 1,
                            max_retries,
                            delay,
                        )
                        if delay > 0:
                            time.sleep(delay)
                        continue
                    raise

        with self._engine.begin() as connection:
            connection.exec_driver_sql(
                "CREATE INDEX IF NOT EXISTS ix_scheduled_tasks_next_run_at "
                "ON scheduled_tasks (next_run_at)"
            )

    def _ensure_scheduled_task_run_detail_columns(self) -> None:
        """Add queue/budget detail columns to existing SQLite scheduled_task_runs tables."""
        if not self._is_sqlite_engine:
            return
        try:
            existing = {
                column["name"]
                for column in inspect(self._engine).get_columns(
                    ScheduledTaskRun.__tablename__
                )
            }
        except Exception as exc:
            logger.warning(
                "[scheduled tasks] failed to inspect run detail columns; "
                "skipping best-effort SQLite run detail column backfill: %s",
                exc,
            )
            return
        column_sql = {
            "task_queue_id": "VARCHAR(64)",
            "summary_json": "TEXT",
        }
        for column, column_type in column_sql.items():
            if column in existing:
                continue
            try:
                with self._engine.begin() as connection:
                    connection.exec_driver_sql(
                        f"ALTER TABLE {ScheduledTaskRun.__tablename__} "
                        f"ADD COLUMN {column} {column_type}"
                    )
                existing.add(column)
            except OperationalError as exc:
                if self._is_sqlite_duplicate_column_error(exc, column):
                    existing.add(column)
                    continue
                raise

    def _ensure_decision_signal_profile_schema(self) -> None:
        """Add and backfill nullable decision_profile for existing SQLite DBs."""

        if not self._is_sqlite_engine:
            return
        inspector = inspect(self._engine)
        if not inspector.has_table(DecisionSignalRecord.__tablename__):
            return

        try:
            existing = {
                column["name"]
                for column in inspector.get_columns(DecisionSignalRecord.__tablename__)
            }
        except Exception as exc:
            logger.error(
                "[DecisionSignal] failed to inspect decision_profile column; "
                "profile migration cannot continue safely: %s",
                exc,
            )
            raise

        if "decision_profile" not in existing:
            try:
                with self._engine.begin() as connection:
                    connection.exec_driver_sql(
                        f"ALTER TABLE {DecisionSignalRecord.__tablename__} "
                        "ADD COLUMN decision_profile VARCHAR(16)"
                    )
            except OperationalError as exc:
                if not self._is_sqlite_duplicate_column_error(exc, "decision_profile"):
                    raise

        self._ensure_decision_signal_profile_indexes()
        self._backfill_decision_signal_profile_from_metadata()

    def _ensure_decision_signal_profile_indexes(self) -> None:
        """Create profile-aware indexes without dropping legacy indexes."""

        expected_indexes = {
            "ix_decision_signals_decision_profile": ["decision_profile"],
            "ix_decision_signal_market_stock_profile_created": [
                "market", "stock_code", "decision_profile", "created_at",
            ],
            "ix_decision_signal_report_type_market_stock_profile_action_horizon_phase": [
                "source_report_id", "source_type", "market", "stock_code",
                "decision_profile", "action", "horizon", "market_phase",
            ],
            "ix_decision_signal_trace_type_market_stock_profile_action_horizon_phase": [
                "trace_id", "source_type", "market", "stock_code",
                "decision_profile", "action", "horizon", "market_phase",
            ],
        }
        with self._engine.begin() as connection:
            for index_name, columns in expected_indexes.items():
                connection.exec_driver_sql(
                    f"CREATE INDEX IF NOT EXISTS {index_name} "
                    f"ON decision_signals ({', '.join(columns)})"
                )

        actual_indexes = {
            index["name"]: index["column_names"]
            for index in inspect(self._engine).get_indexes(
                DecisionSignalRecord.__tablename__
            )
        }
        for index_name, expected_columns in expected_indexes.items():
            if actual_indexes.get(index_name) != expected_columns:
                raise RuntimeError(
                    "decision_profile index verification failed: "
                    f"index={index_name} expected={expected_columns} "
                    f"actual={actual_indexes.get(index_name)}"
                )

    def _backfill_decision_signal_profile_from_metadata(self) -> None:
        stats = {
            "candidate_count": 0,
            "backfilled_count": 0,
            "guard_skipped_count": 0,
            "missing_metadata_count": 0,
            "missing_profile_count": 0,
            "invalid_json_count": 0,
            "non_object_count": 0,
            "invalid_profile_count": 0,
            "skipped_existing_profile_count": 0,
        }
        with self._engine.begin() as connection:
            stats["skipped_existing_profile_count"] = connection.execute(
                text(
                    "SELECT COUNT(*) FROM decision_signals "
                    "WHERE decision_profile IS NOT NULL"
                )
            ).scalar_one()
            candidate_rows = [
                (row["id"], row["metadata_json"])
                for row in connection.execute(
                    text(
                        "SELECT id, metadata_json FROM decision_signals "
                        "WHERE decision_profile IS NULL ORDER BY id"
                    )
                ).mappings()
            ]
            stats["candidate_count"] = len(candidate_rows)

            for signal_id, metadata_json in candidate_rows:
                if metadata_json is None:
                    stats["missing_metadata_count"] += 1
                    continue
                try:
                    metadata = json.loads(metadata_json)
                except (TypeError, ValueError, RecursionError):
                    stats["invalid_json_count"] += 1
                    continue
                if not isinstance(metadata, dict):
                    stats["non_object_count"] += 1
                    continue

                raw_profile = metadata.get("decision_profile")
                if raw_profile is None or (
                    isinstance(raw_profile, str) and not raw_profile.strip()
                ):
                    stats["missing_profile_count"] += 1
                    continue
                profile = extract_legacy_decision_profile(metadata)
                if profile is None:
                    stats["invalid_profile_count"] += 1
                    continue

                result = connection.execute(
                    text(
                        "UPDATE decision_signals "
                        "SET decision_profile = :decision_profile "
                        "WHERE id = :signal_id AND decision_profile IS NULL"
                    ),
                    {"decision_profile": profile, "signal_id": signal_id},
                )
                if result.rowcount == 1:
                    stats["backfilled_count"] += 1
                elif result.rowcount == 0:
                    stats["guard_skipped_count"] += 1
                else:
                    raise RuntimeError(
                        "decision_profile backfill updated an unexpected number "
                        f"of rows for signal_id={signal_id}: {result.rowcount}"
                    )

            classified_count = sum(
                stats[key]
                for key in (
                    "backfilled_count",
                    "guard_skipped_count",
                    "missing_metadata_count",
                    "missing_profile_count",
                    "invalid_json_count",
                    "non_object_count",
                    "invalid_profile_count",
                )
            )
            if classified_count != stats["candidate_count"]:
                raise RuntimeError(
                    "decision_profile migration stats did not classify every "
                    f"candidate: candidates={stats['candidate_count']} "
                    f"classified={classified_count}"
                )
        logger.info(
            "[DecisionSignal] decision_profile migration stats: "
            "candidate_count=%s backfilled_count=%s guard_skipped_count=%s "
            "missing_metadata_count=%s missing_profile_count=%s "
            "invalid_json_count=%s non_object_count=%s invalid_profile_count=%s "
            "skipped_existing_profile_count=%s",
            stats["candidate_count"],
            stats["backfilled_count"],
            stats["guard_skipped_count"],
            stats["missing_metadata_count"],
            stats["missing_profile_count"],
            stats["invalid_json_count"],
            stats["non_object_count"],
            stats["invalid_profile_count"],
            stats["skipped_existing_profile_count"],
        )

    def _ensure_intelligence_items_unique_index(self) -> None:
        if not self._is_sqlite_engine:
            return

        if not inspect(self._engine).has_table("intelligence_items"):
            return

        try:
            unique_indexes = self._list_sqlite_unique_indexes("intelligence_items")
        except Exception as exc:
            logger.warning(
                "[Intelligence items] failed to inspect unique indexes; "
                "skip migration/repair: %s",
                exc,
            )
            return

        target_columns = ("source_id", "url", "scope_type", "scope_value", "market")
        has_target_index = any(tuple(cols) == target_columns for cols in unique_indexes)
        has_legacy_url_unique = any(tuple(cols) == ("url",) for cols in unique_indexes)

        if has_target_index:
            return
        if unique_indexes and not has_legacy_url_unique:
            # Table has other unique index shapes; avoid aggressive changes and add
            # the expected scoped uniqueness directly.
            self._ensure_intelligence_items_scoped_unique_index_once()
            return

        self._rebuild_intelligence_items_table()

    def _rebuild_intelligence_items_table(self) -> None:
        temporary_table = f"intelligence_items_recreate_tmp_{int(time.time() * 1_000_000_000)}"
        columns = [column.name for column in IntelligenceItem.__table__.columns]
        select_clause = ", ".join(f'"{column}"' for column in columns)
        scoped_index_columns = ", ".join(["source_id", "url", "scope_type", "scope_value", "market"])
        scoped_index_name = "uix_intel_item_scope"

        tmp_metadata = MetaData()
        tmp_table = Table(
            temporary_table,
            tmp_metadata,
            *(column.copy() for column in IntelligenceItem.__table__.columns),
        )
        logger.info("Rebuilding intelligence_items table to align composite uniqueness constraints.")
        with self._engine.begin() as connection:
            connection.execute(text(f'DROP TABLE IF EXISTS "{temporary_table}"'))
            tmp_table.create(connection)
            connection.execute(
                text(
                    f"INSERT INTO \"{temporary_table}\" ({select_clause}) "
                    f"SELECT {select_clause} FROM intelligence_items"
                )
            )
            connection.execute(text('DROP TABLE "intelligence_items"'))
            connection.execute(
                text(f'ALTER TABLE "{temporary_table}" RENAME TO intelligence_items')
            )
            connection.execute(
                text(
                    f"CREATE UNIQUE INDEX IF NOT EXISTS {scoped_index_name} ON "
                    f"intelligence_items ({scoped_index_columns})"
                )
            )

    def _ensure_intelligence_items_scoped_unique_index_once(self) -> None:
        target_index_name = "uix_intel_item_scope"
        with self._engine.begin() as connection:
            rows = connection.execute(
                text("PRAGMA index_list(intelligence_items)")
            ).fetchall()
            for row in rows:
                if row[1] == target_index_name:
                    return
            index_columns = ", ".join(["source_id", "url", "scope_type", "scope_value", "market"])
            connection.execute(
                text(
                    f"CREATE UNIQUE INDEX IF NOT EXISTS {target_index_name} ON "
                    f"intelligence_items ({index_columns})"
                )
            )

    def _list_sqlite_unique_indexes(self, table_name: str):
        with self._engine.connect() as connection:
            rows = connection.execute(
                text(f"PRAGMA index_list({table_name})")
            ).fetchall()
            unique_indexes = []
            for row in rows:
                # row: (seq, name, unique, origin, partial)
                if int(row[2]) != 1:
                    continue
                index_name = row[1]
                index_columns = []
                for index_info in connection.execute(
                    text(f"PRAGMA index_xinfo({index_name})")
                ).fetchall():
                    # index_xinfo: (seqno, cid, name, desc, coll, key, ... )
                    column_name = index_info[2]
                    if column_name is None:
                        continue
                    index_columns.append(column_name)
                unique_indexes.append(index_columns)
            return unique_indexes

    def _ensure_paper_trade_fee_column(self) -> None:
        """Add the nullable `paper_trades.fee` column to existing SQLite DBs.

        `create_all` only creates missing tables, so databases created before fee
        modelling keep a `paper_trades` without the column. Existing rows stay
        NULL and read back as 0, which is accurate for them: those fills were
        booked with no fee, and their cash movements reflect that.
        """
        if not self._is_sqlite_engine:
            return
        try:
            existing = {
                column["name"]
                for column in inspect(self._engine).get_columns(PaperTradeRecord.__tablename__)
            }
        except Exception as exc:
            logger.warning(
                "[paper trade] failed to inspect fee column; "
                "skipping best-effort SQLite fee column backfill: %s",
                exc,
            )
            return

        if "fee" in existing:
            return

        max_retries = self._sqlite_write_retry_max
        for attempt in range(max_retries + 1):
            try:
                with self._engine.begin() as connection:
                    connection.exec_driver_sql(
                        f"ALTER TABLE {PaperTradeRecord.__tablename__} ADD COLUMN fee FLOAT"
                    )
                return
            except OperationalError as exc:
                if self._is_sqlite_duplicate_column_error(exc, "fee"):
                    return
                if self._is_sqlite_locked_error(exc) and attempt < max_retries:
                    delay = self._sqlite_write_retry_base_delay * (2 ** attempt)
                    logger.warning(
                        "[paper trade] SQLite fee column backfill locked, retrying: %s (%s/%s, %.2fs)",
                        exc,
                        attempt + 1,
                        max_retries + 1,
                        delay,
                    )
                    if delay > 0:
                        time.sleep(delay)
                    continue
                raise

    def _ensure_paper_position_realized_columns(self) -> None:
        """Add per-position realized P&L columns to existing SQLite DBs.

        `create_all` only creates missing tables, so databases created before
        per-position accounting keep `paper_positions` without these columns.
        Existing rows stay NULL: the service recomputes a legacy row from its own
        average cost and close price instead of the old code-wide trade totals,
        which were retroactively changed by reopening the same stock.
        """
        if not self._is_sqlite_engine:
            return
        try:
            existing = {
                column["name"]
                for column in inspect(self._engine).get_columns(PaperPositionRecord.__tablename__)
            }
        except Exception as exc:
            logger.warning(
                "[paper position] failed to inspect realized P&L columns; "
                "skipping best-effort SQLite column backfill: %s",
                exc,
            )
            return

        column_sql = {
            "realized_pnl": "FLOAT",
            "realized_cost_basis": "FLOAT",
        }
        max_retries = self._sqlite_write_retry_max
        for column, column_type in column_sql.items():
            if column in existing:
                continue
            for attempt in range(max_retries + 1):
                try:
                    with self._engine.begin() as connection:
                        connection.exec_driver_sql(
                            f"ALTER TABLE {PaperPositionRecord.__tablename__} "
                            f"ADD COLUMN {column} {column_type}"
                        )
                    existing.add(column)
                    break
                except OperationalError as exc:
                    if self._is_sqlite_duplicate_column_error(exc, column):
                        existing.add(column)
                        break
                    if self._is_sqlite_locked_error(exc) and attempt < max_retries:
                        delay = self._sqlite_write_retry_base_delay * (2 ** attempt)
                        logger.warning(
                            "[paper position] SQLite realized P&L column backfill locked, "
                            "retrying: %s (%s/%s, %.2fs)",
                            column,
                            attempt + 1,
                            max_retries,
                            delay,
                        )
                        if delay > 0:
                            time.sleep(delay)
                        continue
                    raise

    def _ensure_decision_signal_outcome_benchmark_columns(self) -> None:
        """Add nullable benchmark columns to existing SQLite outcome tables.

        `create_all` only creates missing tables, so databases created before
        benchmark excess tracking keep a `decision_signal_outcomes` table
        without these columns. Historical rows stay NULL and are backfilled by
        the benchmark backfill stage; nothing is recomputed here.
        """
        if not self._is_sqlite_engine:
            return
        try:
            existing = {
                column["name"]
                for column in inspect(self._engine).get_columns(
                    DecisionSignalOutcomeRecord.__tablename__
                )
            }
        except Exception as exc:
            logger.warning(
                "[decision signal outcome] failed to inspect benchmark columns; "
                "skipping best-effort SQLite benchmark column backfill: %s",
                exc,
            )
            return

        column_sql = {
            "benchmark_code": "VARCHAR(32)",
            "benchmark_return_pct": "FLOAT",
            "excess_return_pct": "FLOAT",
            "benchmark_status": "VARCHAR(24)",
            "benchmark_checked_at": "DATETIME",
        }
        max_retries = self._sqlite_write_retry_max
        for column, column_type in column_sql.items():
            if column in existing:
                continue
            for attempt in range(max_retries + 1):
                try:
                    with self._engine.begin() as connection:
                        connection.exec_driver_sql(
                            f"ALTER TABLE {DecisionSignalOutcomeRecord.__tablename__} "
                            f"ADD COLUMN {column} {column_type}"
                        )
                    existing.add(column)
                    break
                except OperationalError as exc:
                    if self._is_sqlite_duplicate_column_error(exc, column):
                        existing.add(column)
                        break
                    if self._is_sqlite_locked_error(exc) and attempt < max_retries:
                        delay = self._sqlite_write_retry_base_delay * (2 ** attempt)
                        logger.warning(
                            "[decision signal outcome] SQLite benchmark column backfill "
                            "locked, retrying: %s (%s/%s, %.2fs)",
                            column,
                            attempt + 1,
                            max_retries,
                            delay,
                        )
                        if delay > 0:
                            time.sleep(delay)
                        continue
                    raise

        with self._engine.begin() as connection:
            connection.exec_driver_sql(
                "CREATE INDEX IF NOT EXISTS ix_decision_signal_outcome_benchmark_backlog "
                "ON decision_signal_outcomes "
                "(engine_version, benchmark_status, benchmark_checked_at)"
            )

    def _ensure_fund_nav_review_restore_columns(self) -> None:
        """Add nullable restoration columns to existing SQLite fund review tables.

        `create_all` only creates missing tables, so databases created before
        dividend restoration keep a `fund_nav_reviews` table without these
        columns. Existing rows stay NULL until the restore backfill evaluates
        them; nothing is recomputed here.
        """
        if not self._is_sqlite_engine:
            return
        try:
            existing = {
                column["name"]
                for column in inspect(self._engine).get_columns(
                    FundNavReviewRecord.__tablename__
                )
            }
        except Exception as exc:
            logger.warning(
                "[fund nav review] failed to inspect restore columns; "
                "skipping best-effort SQLite restore column backfill: %s",
                exc,
            )
            return

        column_sql = {
            "anchor_acc_nav": "FLOAT",
            "eval_acc_nav": "FLOAT",
            "acc_nav_return_pct": "FLOAT",
            "acc_max_drawdown_pct": "FLOAT",
            "restored_return_pct": "FLOAT",
            "restored_max_drawdown_pct": "FLOAT",
            "restored_basis": "VARCHAR(24)",
            "restored_reason": "VARCHAR(48)",
            "restored_events": "INTEGER",
            "restored_checked_at": "DATETIME",
        }
        max_retries = self._sqlite_write_retry_max
        for column, column_type in column_sql.items():
            if column in existing:
                continue
            for attempt in range(max_retries + 1):
                try:
                    with self._engine.begin() as connection:
                        connection.exec_driver_sql(
                            f"ALTER TABLE {FundNavReviewRecord.__tablename__} "
                            f"ADD COLUMN {column} {column_type}"
                        )
                    existing.add(column)
                    break
                except OperationalError as exc:
                    if self._is_sqlite_duplicate_column_error(exc, column):
                        existing.add(column)
                        break
                    if self._is_sqlite_locked_error(exc) and attempt < max_retries:
                        delay = self._sqlite_write_retry_base_delay * (2 ** attempt)
                        logger.warning(
                            "[fund nav review] SQLite restore column backfill "
                            "locked, retrying: %s (%s/%s, %.2fs)",
                            column,
                            attempt + 1,
                            max_retries,
                            delay,
                        )
                        if delay > 0:
                            time.sleep(delay)
                        continue
                    raise

        with self._engine.begin() as connection:
            connection.exec_driver_sql(
                "CREATE INDEX IF NOT EXISTS ix_fund_nav_review_restore_backlog "
                "ON fund_nav_reviews "
                "(engine_version, eval_status, restored_checked_at)"
            )

    def _ensure_proactive_message_legacy_key(self) -> None:
        """Ensure the legacy_key column/index exists for older proactive_messages tables."""
        if not self._is_sqlite_engine:
            return
        try:
            with self._engine.begin() as connection:
                columns = [
                    row[1]
                    for row in connection.exec_driver_sql("PRAGMA table_info(proactive_messages)")
                ]
                if columns and "legacy_key" not in columns:
                    connection.exec_driver_sql(
                        "ALTER TABLE proactive_messages ADD COLUMN legacy_key VARCHAR(80)"
                    )
                connection.exec_driver_sql(
                    "CREATE UNIQUE INDEX IF NOT EXISTS "
                    "uix_proactive_messages_legacy_key ON proactive_messages(legacy_key)"
                )
        except Exception as exc:  # pragma: no cover - defensive migration
            logger.warning("Ensure proactive_messages legacy_key failed: %s", exc)

    def _migrate_legacy_proactive_messages(self) -> None:
        """Move legacy proactive chat messages into proactive_messages.

        Older builds wrote these into conversation_messages, which put them in
        the normal Chat history. The migration is idempotent via legacy_key;
        chat history now filters the proactive:* sessions out.
        """
        type_by_session = {
            "proactive:daily_brief": ("daily_brief", "助手日报"),
            "proactive:event_alerts": ("event", "事件提醒"),
            "proactive:weekly_review": ("weekly", "每周复盘"),
            "proactive:opportunity_scan": ("opportunity", "机会扫描"),
        }
        try:
            with self.session_scope() as session:
                rows = session.execute(
                    select(ConversationMessage).where(
                        and_(
                            ConversationMessage.session_id.in_(list(type_by_session)),
                            ConversationMessage.role == "assistant",
                        )
                    )
                ).scalars().all()
                for message in rows:
                    message_type, label = type_by_session.get(message.session_id, ("unknown", "提醒"))
                    created = message.created_at or datetime.now()
                    title = f"{label} · {created:%Y-%m-%d}"
                    session.execute(
                        sqlite_insert(ProactiveMessage)
                        .values(
                            message_type=message_type,
                            title=title[:200],
                            content=message.content,
                            legacy_key=f"conversation:{message.id}",
                            created_at=created,
                        )
                        .on_conflict_do_nothing(index_elements=["legacy_key"])
                    )
        except Exception as exc:  # pragma: no cover - defensive migration
            logger.warning("Legacy proactive message migration failed: %s", exc)

    def _ensure_llm_usage_telemetry_columns(self) -> None:
        """Add nullable P0a usage telemetry columns to existing SQLite DBs."""
        if not self._is_sqlite_engine:
            return
        try:
            existing = {
                column["name"]
                for column in inspect(self._engine).get_columns(LLMUsage.__tablename__)
            }
        except Exception as exc:
            logger.warning(
                "[LLM usage] failed to inspect telemetry columns; "
                "skipping best-effort SQLite telemetry column backfill: %s",
                exc,
            )
            return

        max_retries = self._sqlite_write_retry_max
        for column, column_type in _LLM_USAGE_TELEMETRY_COLUMN_SQL.items():
            if column in existing:
                continue
            for attempt in range(max_retries + 1):
                try:
                    with self._engine.begin() as connection:
                        connection.exec_driver_sql(
                            f"ALTER TABLE {LLMUsage.__tablename__} "
                            f"ADD COLUMN {column} {column_type}"
                        )
                    existing.add(column)
                    break
                except OperationalError as exc:
                    if self._is_sqlite_duplicate_column_error(exc, column):
                        existing.add(column)
                        break
                    if self._is_sqlite_locked_error(exc) and attempt < max_retries:
                        delay = self._sqlite_write_retry_base_delay * (2 ** attempt)
                        logger.warning(
                            "[LLM usage] SQLite telemetry column backfill locked, "
                            "retrying: %s (%s/%s, %.2fs)",
                            column,
                            attempt + 1,
                            max_retries,
                            delay,
                        )
                        if delay > 0:
                            time.sleep(delay)
                        continue
                    raise

    def _ensure_intelligence_item_scope_values(self) -> None:
        """Backfill nullable intelligence item scopes so SQLite unique keys work."""
        if not self._is_sqlite_engine:
            return
        try:
            existing = {
                column["name"]
                for column in inspect(self._engine).get_columns(IntelligenceItem.__tablename__)
            }
        except Exception as exc:
            logger.warning("资讯池 scope_value 回填检查失败，已跳过: %s", exc)
            return
        if "scope_value" not in existing:
            return
        try:
            with self._engine.begin() as connection:
                connection.exec_driver_sql(
                    f"UPDATE {IntelligenceItem.__tablename__} "
                    "SET scope_value = ? "
                    "WHERE scope_value IS NULL OR scope_value = ''",
                    (INTELLIGENCE_ITEM_NULL_SCOPE_VALUE,),
                )
        except Exception as exc:
            logger.warning("资讯池 scope_value 回填失败，已跳过: %s", exc)

    @classmethod
    def get_instance(cls) -> 'DatabaseManager':
        """获取单例实例"""
        with cls._init_lock:
            if cls._instance is None:
                cls()
            return cls._instance

    @classmethod
    def get_existing_instance(cls) -> Optional['DatabaseManager']:
        """Return the initialized singleton without creating one (for optional reads)."""
        return cls._instance
    
    @classmethod
    def reset_instance(cls) -> None:
        """重置单例（用于测试）"""
        with cls._init_lock:
            if cls._instance is not None:
                if hasattr(cls._instance, '_engine') and cls._instance._engine is not None:
                    cls._instance._engine.dispose()
                cls._instance._initialized = False
                cls._instance = None

    @classmethod
    def _cleanup_engine(cls, engine) -> None:
        """
        清理数据库引擎（atexit 钩子）

        确保程序退出时关闭所有数据库连接，避免 ResourceWarning

        Args:
            engine: SQLAlchemy 引擎对象
        """
        try:
            if engine is not None:
                engine.dispose()
                logger.debug("数据库引擎已清理")
        except Exception as e:
            logger.warning(f"清理数据库引擎时出错: {e}")

    def _install_sqlite_pragma_handler(self) -> None:
        """为 SQLite 连接安装竞争保护参数。"""
        if not self._is_sqlite_engine:
            return

        @event.listens_for(self._engine, "connect")
        def _configure_sqlite_connection(dbapi_connection, _connection_record) -> None:
            cursor = dbapi_connection.cursor()
            try:
                cursor.execute(f"PRAGMA busy_timeout={int(self._sqlite_busy_timeout_ms)}")
                if self._sqlite_file_db and self._sqlite_wal_enabled:
                    cursor.execute("PRAGMA journal_mode=WAL")
            except Exception as exc:
                logger.warning("初始化 SQLite PRAGMA 失败: %s", exc)
            finally:
                cursor.close()

    def _is_file_sqlite_database(self) -> bool:
        database = (self._engine.url.database or "").strip()
        return bool(database) and database.lower() != ":memory:"

    def _run_write_transaction(
        self,
        operation_name: str,
        write_operation: Callable[[Session], T],
    ) -> T:
        max_retries = self._sqlite_write_retry_max if self._is_sqlite_engine else 0

        for attempt in range(max_retries + 1):
            session = self.get_session()
            try:
                if self._is_sqlite_engine:
                    # Acquire the SQLite writer lock before any reads inside
                    # `write_operation()` so pre-write existence checks and the
                    # later upsert share one consistent write window.
                    session.connection().exec_driver_sql("BEGIN IMMEDIATE")
                result = write_operation(session)
                session.commit()
                return result
            except OperationalError as exc:
                session.rollback()
                if (
                    self._is_sqlite_engine
                    and self._is_sqlite_locked_error(exc)
                    and attempt < max_retries
                ):
                    delay = self._sqlite_write_retry_base_delay * (2 ** attempt)
                    logger.warning(
                        "SQLite 写入锁冲突，准备重试: %s (%s/%s, %.2fs)",
                        operation_name,
                        attempt + 1,
                        max_retries,
                        delay,
                    )
                    if delay > 0:
                        time.sleep(delay)
                    continue
                raise
            except Exception:
                session.rollback()
                raise
            finally:
                session.close()

    @staticmethod
    def _is_sqlite_locked_error(exc: OperationalError) -> bool:
        err_text = str(getattr(exc, "orig", exc)).lower()
        return any(
            token in err_text
            for token in (
                "database is locked",
                "database schema is locked",
                "database table is locked",
            )
        )

    @staticmethod
    def _is_sqlite_duplicate_column_error(exc: OperationalError, column: str) -> bool:
        err_text = str(getattr(exc, "orig", exc)).lower()
        return "duplicate column name" in err_text and column.lower() in err_text

    @staticmethod
    def _normalize_daily_date(value: Any) -> Any:
        if isinstance(value, str):
            return datetime.strptime(value, '%Y-%m-%d').date()
        if isinstance(value, pd.Timestamp):
            return value.date()
        if isinstance(value, datetime):
            return value.date()
        return value

    @staticmethod
    def _normalize_sql_value(value: Any) -> Any:
        return None if pd.isna(value) else value
    
    def get_session(self) -> Session:
        """
        获取数据库 Session
        
        使用示例:
            with db.get_session() as session:
                # 执行查询
                session.commit()  # 如果需要
        """
        if not getattr(self, '_initialized', False) or not hasattr(self, '_SessionLocal'):
            raise RuntimeError(
                "DatabaseManager 未正确初始化。"
                "请确保通过 DatabaseManager.get_instance() 获取实例。"
            )
        session = self._SessionLocal()
        try:
            return session
        except Exception:
            session.close()
            raise

    @contextmanager
    def session_scope(self):
        """Provide a transactional scope around a series of operations."""
        session = self.get_session()
        try:
            yield session
            session.commit()
        except Exception:
            session.rollback()
            raise
        finally:
            session.close()
    
    def has_today_data(self, code: str, target_date: Optional[date] = None) -> bool:
        """
        检查是否已有指定日期的数据
        
        用于断点续传逻辑：如果已有数据则跳过网络请求
        
        Args:
            code: 股票代码
            target_date: 目标日期（默认今天）
            
        Returns:
            是否存在数据
        """
        if target_date is None:
            target_date = date.today()
        # 注意：这里的 target_date 语义是“自然日”，而不是“最新交易日”。
        # 在周末/节假日/非交易日运行时，即使数据库已有最新交易日数据，这里也会返回 False。
        # 该行为目前保留（按需求不改逻辑）。
        
        with self.get_session() as session:
            result = session.execute(
                select(StockDaily).where(
                    and_(
                        StockDaily.code == code,
                        StockDaily.date == target_date
                    )
                )
            ).scalar_one_or_none()
            
            return result is not None
    
    def get_latest_data(
        self, 
        code: str, 
        days: int = 2
    ) -> List[StockDaily]:
        """
        获取最近 N 天的数据
        
        用于计算"相比昨日"的变化
        
        Args:
            code: 股票代码
            days: 获取天数
            
        Returns:
            StockDaily 对象列表（按日期降序）
        """
        with self.get_session() as session:
            results = session.execute(
                select(StockDaily)
                .where(StockDaily.code == code)
                .order_by(desc(StockDaily.date))
                .limit(days)
            ).scalars().all()
            
            return list(results)

    def save_news_intel(
        self,
        code: str,
        name: str,
        dimension: str,
        query: str,
        response: 'SearchResponse',
        query_context: Optional[Dict[str, str]] = None
    ) -> int:
        """
        保存新闻情报到数据库

        去重策略：
        - 优先按 URL 去重（唯一约束）
        - URL 缺失时按 title + source + published_date 进行软去重

        关联策略：
        - query_context 记录用户查询信息（平台、用户、会话、原始指令等）
        """
        if not response or not response.results:
            return 0

        saved_count = 0
        query_ctx = query_context or {}
        current_query_id = (query_ctx.get("query_id") or "").strip()

        def _write(session: Session) -> int:
            local_saved_count = 0

            for item in response.results:
                title = (item.title or '').strip()
                url = (item.url or '').strip()
                source = (item.source or '').strip()
                snippet = (item.snippet or '').strip()
                published_date = self._parse_published_date(item.published_date)

                if not title and not url:
                    continue

                url_key = url or self._build_fallback_url_key(
                    code=code,
                    title=title,
                    source=source,
                    published_date=published_date
                )

                existing = session.execute(
                    select(NewsIntel).where(NewsIntel.url == url_key)
                ).scalar_one_or_none()

                if existing:
                    existing.name = name or existing.name
                    existing.dimension = dimension or existing.dimension
                    existing.query = query or existing.query
                    existing.provider = response.provider or existing.provider
                    existing.snippet = snippet or existing.snippet
                    existing.source = source or existing.source
                    existing.published_date = published_date or existing.published_date
                    existing.fetched_at = datetime.now()

                    if query_context:
                        if not existing.query_id and current_query_id:
                            existing.query_id = current_query_id
                        existing.query_source = (
                            query_context.get("query_source") or existing.query_source
                        )
                        existing.requester_platform = (
                            query_context.get("requester_platform") or existing.requester_platform
                        )
                        existing.requester_user_id = (
                            query_context.get("requester_user_id") or existing.requester_user_id
                        )
                        existing.requester_user_name = (
                            query_context.get("requester_user_name") or existing.requester_user_name
                        )
                        existing.requester_chat_id = (
                            query_context.get("requester_chat_id") or existing.requester_chat_id
                        )
                        existing.requester_message_id = (
                            query_context.get("requester_message_id") or existing.requester_message_id
                        )
                        existing.requester_query = (
                            query_context.get("requester_query") or existing.requester_query
                        )
                    continue

                try:
                    with session.begin_nested():
                        record = NewsIntel(
                            code=code,
                            name=name,
                            dimension=dimension,
                            query=query,
                            provider=response.provider,
                            title=title,
                            snippet=snippet,
                            url=url_key,
                            source=source,
                            published_date=published_date,
                            fetched_at=datetime.now(),
                            query_id=current_query_id or None,
                            query_source=query_ctx.get("query_source"),
                            requester_platform=query_ctx.get("requester_platform"),
                            requester_user_id=query_ctx.get("requester_user_id"),
                            requester_user_name=query_ctx.get("requester_user_name"),
                            requester_chat_id=query_ctx.get("requester_chat_id"),
                            requester_message_id=query_ctx.get("requester_message_id"),
                            requester_query=query_ctx.get("requester_query"),
                        )
                        session.add(record)
                        session.flush()
                    local_saved_count += 1
                except IntegrityError:
                    logger.debug("新闻情报重复（已跳过）: %s %s", code, url_key)

            return local_saved_count

        try:
            saved_count = self._run_write_transaction(
                f"save_news_intel[{code}]",
                _write,
            )
            logger.info(f"保存新闻情报成功: {code}, 新增 {saved_count} 条")
        except Exception as e:
            logger.error(f"保存新闻情报失败: {e}")
            raise

        return saved_count

    def save_fundamental_snapshot(
        self,
        query_id: str,
        code: str,
        payload: Optional[Dict[str, Any]],
        source_chain: Optional[Any] = None,
        coverage: Optional[Any] = None,
    ) -> int:
        """
        保存基本面快照（P0 write-only）。失败不抛异常，返回写入条数 0/1。
        """
        if not query_id or not code or payload is None:
            return 0

        try:
            def _write(session: Session) -> int:
                session.add(
                    FundamentalSnapshot(
                        query_id=query_id,
                        code=code,
                        payload=self._safe_json_dumps(payload),
                        source_chain=self._safe_json_dumps(source_chain or []),
                        coverage=self._safe_json_dumps(coverage or {}),
                    )
                )
                return 1
            return self._run_write_transaction(
                f"save_fundamental_snapshot[{query_id}:{code}]",
                _write,
            )
        except Exception as e:
            logger.debug(
                "基本面快照写入失败（fail-open）: query_id=%s code=%s err=%s",
                query_id,
                code,
                e,
            )
            return 0

    def get_latest_fundamental_snapshot(
        self,
        query_id: str,
        code: str,
    ) -> Optional[Dict[str, Any]]:
        """
        获取指定 query_id + code 的最新基本面快照 payload。

        读取失败或不存在时返回 None（fail-open）。
        """
        if not query_id or not code:
            return None

        with self.get_session() as session:
            try:
                row = session.execute(
                    select(FundamentalSnapshot)
                    .where(
                        and_(
                            FundamentalSnapshot.query_id == query_id,
                            FundamentalSnapshot.code == code,
                        )
                    )
                    .order_by(desc(FundamentalSnapshot.created_at))
                    .limit(1)
                ).scalar_one_or_none()
            except Exception as e:
                logger.debug(
                    "基本面快照读取失败（fail-open）: query_id=%s code=%s err=%s",
                    query_id,
                    code,
                    e,
                )
                return None

            if row is None:
                return None
            try:
                payload = json.loads(row.payload or "{}")
                return payload if isinstance(payload, dict) else None
            except Exception:
                return None

    def save_screening_run(self, payload: Dict[str, Any]) -> int:
        """Persist one completed screening response without blocking screening on DB errors."""
        run_id = str(payload.get("run_id") or "").strip()
        if not run_id:
            return 0
        normalized_payload = dict(payload)
        warnings = self._screening_warning_values(normalized_payload)
        normalized_payload["warnings"] = warnings

        values = {
            "strategy": str(normalized_payload.get("strategy") or "").strip() or "unknown",
            "market": str(normalized_payload.get("market") or "").strip() or "cn",
            "snapshot_source": str(normalized_payload.get("snapshot_source") or "").strip() or None,
            "snapshot_count": self._optional_int(normalized_payload.get("snapshot_count")),
            "after_filter_count": self._optional_int(normalized_payload.get("after_filter_count")),
            "candidate_count": self._optional_int(normalized_payload.get("candidate_count")) or 0,
            "llm_ranked": self._optional_bool(normalized_payload.get("llm_ranked")),
            "daily_enriched": self._optional_bool(normalized_payload.get("daily_enriched")),
            "source_errors_json": self._safe_json_dumps(normalized_payload.get("source_errors") or []),
            "warnings_json": self._safe_json_dumps(warnings),
            "result_json": self._safe_json_dumps(normalized_payload),
        }

        try:
            def _write(session: Session) -> int:
                row = session.execute(
                    select(ScreeningRun).where(ScreeningRun.run_id == run_id)
                ).scalar_one_or_none()
                if row is None:
                    session.add(ScreeningRun(run_id=run_id, **values))
                else:
                    for key, value in values.items():
                        setattr(row, key, value)
                return 1

            return self._run_write_transaction(
                f"save_screening_run[{run_id}]",
                _write,
            )
        except Exception as exc:
            logger.warning(
                "选股运行历史写入失败（fail-open）: run_id=%s err=%s",
                run_id,
                exc,
            )
            return 0

    def list_screening_runs(
        self,
        *,
        limit: int = 20,
        strategy: Optional[str] = None,
        market: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        """List recent screening runs as compact summaries."""
        normalized_limit = max(0, min(int(limit), 100))
        if normalized_limit <= 0:
            return []

        with self.get_session() as session:
            statement = select(ScreeningRun)
            if strategy:
                statement = statement.where(ScreeningRun.strategy == str(strategy).strip())
            if market:
                statement = statement.where(ScreeningRun.market == str(market).strip())
            rows = session.execute(
                statement.order_by(desc(ScreeningRun.created_at), desc(ScreeningRun.id)).limit(normalized_limit)
            ).scalars().all()
            return [self._screening_run_to_dict(row, include_result=False) for row in rows]

    def get_screening_run(self, run_id: str) -> Optional[Dict[str, Any]]:
        """Load a completed screening run by its stable run id."""
        normalized_run_id = str(run_id or "").strip()
        if not normalized_run_id:
            return None
        with self.get_session() as session:
            row = session.execute(
                select(ScreeningRun).where(ScreeningRun.run_id == normalized_run_id)
            ).scalar_one_or_none()
            if row is None:
                return None
            return self._screening_run_to_dict(row, include_result=True)

    @staticmethod
    def _optional_int(value: Any) -> Optional[int]:
        if value is None or value == "":
            return None
        try:
            return int(value)
        except (TypeError, ValueError):
            return None

    @staticmethod
    def _optional_bool(value: Any) -> Optional[bool]:
        if value is None:
            return None
        if isinstance(value, bool):
            return value
        if isinstance(value, str):
            normalized = value.strip().lower()
            if normalized in {"true", "1", "yes", "on"}:
                return True
            if normalized in {"false", "0", "no", "off"}:
                return False
            return None
        return bool(value)

    @staticmethod
    def _screening_json_list(value: Optional[str]) -> List[Any]:
        try:
            decoded = json.loads(value or "[]")
        except (TypeError, ValueError):
            return []
        return decoded if isinstance(decoded, list) else []

    @staticmethod
    def _screening_text_list(value: Any) -> List[str]:
        if isinstance(value, list):
            result = []
            for item in value:
                text = str(item or "").strip()
                if text:
                    result.append(text)
            return result
        text = str(value or "").strip()
        return [text] if text else []

    @classmethod
    def _screening_warning_values(cls, payload: Dict[str, Any]) -> List[str]:
        warnings: List[str] = []
        seen: set[str] = set()
        for key in ("warnings", "degradation"):
            for item in cls._screening_text_list(payload.get(key)):
                if item in seen:
                    continue
                seen.add(item)
                warnings.append(item)
        return warnings

    @classmethod
    def _screening_run_to_dict(
        cls,
        row: ScreeningRun,
        *,
        include_result: bool,
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "run_id": row.run_id,
            "strategy": row.strategy,
            "market": row.market,
            "snapshot_source": row.snapshot_source or "",
            "snapshot_count": row.snapshot_count,
            "after_filter_count": row.after_filter_count,
            "candidate_count": row.candidate_count,
            "llm_ranked": row.llm_ranked,
            "daily_enriched": row.daily_enriched,
            "source_errors": cls._screening_json_list(row.source_errors_json),
            "warnings": cls._screening_json_list(row.warnings_json),
            "created_at": row.created_at.isoformat() if row.created_at else None,
        }
        if include_result:
            try:
                result = json.loads(row.result_json or "{}")
            except (TypeError, ValueError):
                result = {}
            payload["result"] = result if isinstance(result, dict) else {}
        return payload

    def get_recent_news(self, code: str, days: int = 7, limit: int = 20) -> List[NewsIntel]:
        """
        获取指定股票最近 N 天的新闻情报
        """
        cutoff_date = datetime.now() - timedelta(days=days)

        with self.get_session() as session:
            results = session.execute(
                select(NewsIntel)
                .where(
                    and_(
                        NewsIntel.code == code,
                        NewsIntel.fetched_at >= cutoff_date
                    )
                )
                .order_by(desc(NewsIntel.fetched_at))
                .limit(limit)
            ).scalars().all()

            return list(results)

    def get_news_intel_by_query_id(self, query_id: str, limit: int = 20) -> List[NewsIntel]:
        """
        根据 query_id 获取新闻情报列表

        Args:
            query_id: 分析记录唯一标识
            limit: 返回数量限制

        Returns:
            NewsIntel 列表（按发布时间或抓取时间倒序）
        """
        from sqlalchemy import func

        with self.get_session() as session:
            results = session.execute(
                select(NewsIntel)
                .where(NewsIntel.query_id == query_id)
                .order_by(
                    desc(func.coalesce(NewsIntel.published_date, NewsIntel.fetched_at)),
                    desc(NewsIntel.fetched_at)
                )
                .limit(limit)
            ).scalars().all()

            return list(results)

    def save_analysis_history(
        self,
        result: Any,
        query_id: str,
        report_type: str,
        news_content: Optional[str],
        context_snapshot: Optional[Dict[str, Any]] = None,
        save_snapshot: bool = True
    ) -> int:
        """
        保存分析结果历史记录。

        Returns:
            新保存的 AnalysisHistory.id；保存失败返回 0。
        """
        if result is None:
            return 0

        sniper_points = self._extract_sniper_points(result)
        raw_result = self._build_raw_result(result)
        context_text = None
        if save_snapshot and context_snapshot is not None:
            context_text = self._safe_json_dumps(context_snapshot)

        try:
            def _write(session: Session) -> int:
                history = AnalysisHistory(
                    query_id=query_id,
                    code=result.code,
                    name=result.name,
                    report_type=report_type,
                    sentiment_score=result.sentiment_score,
                    operation_advice=result.operation_advice,
                    trend_prediction=result.trend_prediction,
                    analysis_summary=result.analysis_summary,
                    raw_result=self._safe_json_dumps(raw_result),
                    news_content=news_content,
                    context_snapshot=context_text,
                    ideal_buy=sniper_points.get("ideal_buy"),
                    secondary_buy=sniper_points.get("secondary_buy"),
                    stop_loss=sniper_points.get("stop_loss"),
                    take_profit=sniper_points.get("take_profit"),
                    created_at=datetime.now(),
                )
                session.add(history)
                session.flush()
                return int(history.id or 0)
            return self._run_write_transaction(
                f"save_analysis_history[{result.code}]",
                _write,
            )
        except Exception as e:
            logger.error(f"保存分析历史失败: {e}")
            return 0

    def update_analysis_history_diagnostics(
        self,
        *,
        query_id: str,
        code: Optional[str] = None,
        diagnostics: Optional[Dict[str, Any]] = None,
        notification_runs: Optional[List[Dict[str, Any]]] = None,
    ) -> int:
        """
        更新已保存分析历史的运行诊断快照。

        通知结果通常在分析历史落库后才产生，因此这里仅补写
        context_snapshot.diagnostics，不改变报告正文或其它历史字段。
        """
        if not query_id or (diagnostics is None and not notification_runs):
            return 0

        try:
            def _write(session: Session) -> int:
                conditions = [AnalysisHistory.query_id == query_id]
                if code:
                    conditions.append(AnalysisHistory.code == code)

                row = session.execute(
                    select(AnalysisHistory)
                    .where(and_(*conditions))
                    .order_by(desc(AnalysisHistory.created_at))
                    .limit(1)
                ).scalars().first()
                if row is None:
                    return 0

                context_snapshot: Dict[str, Any] = {}
                if row.context_snapshot:
                    try:
                        parsed = json.loads(row.context_snapshot)
                        if isinstance(parsed, dict):
                            context_snapshot = parsed
                    except Exception:
                        context_snapshot = {}

                if diagnostics is not None:
                    context_snapshot["diagnostics"] = diagnostics
                else:
                    existing_diagnostics = context_snapshot.get("diagnostics")
                    if not isinstance(existing_diagnostics, dict):
                        existing_diagnostics = {
                            "query_id": query_id,
                            "stock_code": code,
                            "notification_runs": [],
                        }
                    runs = existing_diagnostics.get("notification_runs")
                    if not isinstance(runs, list):
                        runs = []
                    trace_id = existing_diagnostics.get("trace_id")
                    for run in notification_runs or []:
                        if isinstance(run, dict):
                            run_payload = dict(run)
                            if trace_id and not run_payload.get("trace_id"):
                                run_payload["trace_id"] = trace_id
                            runs.append(run_payload)
                    existing_diagnostics["notification_runs"] = runs
                    context_snapshot["diagnostics"] = existing_diagnostics
                row.context_snapshot = self._safe_json_dumps(context_snapshot)
                return 1

            return self._run_write_transaction(
                f"update_analysis_history_diagnostics[{query_id}:{code or '*'}]",
                _write,
            )
        except Exception as e:
            logger.warning(
                "更新分析历史诊断快照失败（fail-open）: query_id=%s code=%s err=%s",
                query_id,
                code,
                e,
            )
            return 0

    def get_analysis_history(
        self,
        code: Optional[str] = None,
        query_id: Optional[str] = None,
        days: int = 30,
        limit: int = 50,
        exclude_query_id: Optional[str] = None,
    ) -> List[AnalysisHistory]:
        """
        Query analysis history records.

        Notes:
        - If query_id is provided, perform exact lookup and ignore days window.
        - If query_id is not provided, apply days-based time filtering.
        - exclude_query_id: exclude records with this query_id (for history comparison).
        """
        cutoff_date = datetime.now() - timedelta(days=days)

        with self.get_session() as session:
            conditions = []

            if query_id:
                conditions.append(AnalysisHistory.query_id == query_id)
            else:
                conditions.append(AnalysisHistory.created_at >= cutoff_date)

            if code:
                conditions.append(AnalysisHistory.code == code)

            # exclude_query_id only applies when not doing exact lookup (query_id is None)
            if exclude_query_id and not query_id:
                conditions.append(AnalysisHistory.query_id != exclude_query_id)

            results = session.execute(
                select(AnalysisHistory)
                .where(and_(*conditions))
                .order_by(desc(AnalysisHistory.created_at))
                .limit(limit)
            ).scalars().all()

            return list(results)

    def get_latest_analysis_history_id(
        self,
        *,
        query_id: str,
        code: str,
        report_type: str,
    ) -> Optional[int]:
        """Return the latest matching history id for read-only lookups.

        P2 automatic DecisionSignal extraction receives the freshly saved id
        directly from ``save_analysis_history()`` and does not use this helper.
        """

        if not query_id or not code or not report_type:
            return None

        with self.get_session() as session:
            return session.execute(
                select(AnalysisHistory.id)
                .where(
                    AnalysisHistory.query_id == query_id,
                    AnalysisHistory.code == code,
                    AnalysisHistory.report_type == report_type,
                )
                .order_by(desc(AnalysisHistory.created_at), desc(AnalysisHistory.id))
                .limit(1)
            ).scalar_one_or_none()
    
    def get_analysis_history_stats(self) -> Tuple[int, Optional[int]]:
        """Return ``(record_count, max_id)`` for cheap cache-version checks.

        Read-only and indexed by the primary key, so callers can use it as a
        cache key without loading any history payloads.
        """
        from sqlalchemy import func

        with self.get_session() as session:
            total, max_id = session.execute(
                select(func.count(AnalysisHistory.id), func.max(AnalysisHistory.id))
            ).one()
            return int(total or 0), max_id

    def get_analysis_history_paginated(
        self,
        code: Optional[Union[str, List[str]]] = None,
        report_type: Optional[str] = None,
        start_date: Optional[date] = None,
        end_date: Optional[date] = None,
        offset: int = 0,
        limit: int = 20
    ) -> Tuple[List[AnalysisHistory], int]:
        """
        分页查询分析历史记录（带总数）
        
        Args:
            code: 股票代码筛选
            report_type: 报告类型筛选
            start_date: 开始日期（含）
            end_date: 结束日期（含）
            offset: 偏移量（跳过前 N 条）
            limit: 每页数量
            
        Returns:
            Tuple[List[AnalysisHistory], int]: (记录列表, 总数)
        """
        from sqlalchemy import func
        
        with self.get_session() as session:
            conditions = []
            
            if code:
                if isinstance(code, list):
                    codes = [c for c in code if c]
                    if codes:
                        conditions.append(AnalysisHistory.code.in_(codes))
                else:
                    conditions.append(AnalysisHistory.code == code)
            if report_type:
                conditions.append(AnalysisHistory.report_type == report_type)
            if start_date:
                # created_at >= start_date 00:00:00
                conditions.append(AnalysisHistory.created_at >= datetime.combine(start_date, datetime.min.time()))
            if end_date:
                # created_at < end_date+1 00:00:00 (即 <= end_date 23:59:59)
                conditions.append(AnalysisHistory.created_at < datetime.combine(end_date + timedelta(days=1), datetime.min.time()))
            
            # 构建 where 子句
            where_clause = and_(*conditions) if conditions else True
            
            # 查询总数
            total_query = select(func.count(AnalysisHistory.id)).where(where_clause)
            total = session.execute(total_query).scalar() or 0
            
            # 查询分页数据
            data_query = (
                select(AnalysisHistory)
                .where(where_clause)
                .order_by(desc(AnalysisHistory.created_at))
                .offset(offset)
                .limit(limit)
            )
            results = session.execute(data_query).scalars().all()
            
            return list(results), total

    def count_analysis_by_codes(self, codes: List[str]) -> Dict[str, int]:
        """
        按代码一次性统计历史记录数（GROUP BY），用于批量填充个股栏的
        analysis_count，避免对每只股票逐条查询造成 N+1。

        Args:
            codes: 股票代码（含候选归一化格式）列表

        Returns:
            Dict[code, count]：命中该精确代码的历史记录数。未出现的代码不在结果中。
        """
        codes = sorted({str(c or "").strip() for c in codes if c})
        if not codes:
            return {}
        from sqlalchemy import func

        with self.get_session() as session:
            rows = session.execute(
                select(AnalysisHistory.code, func.count(AnalysisHistory.id))
                .where(AnalysisHistory.code.in_(codes))
                .group_by(AnalysisHistory.code)
            ).all()
            return {code: count for code, count in rows}

    def get_analysis_history_by_id(self, record_id: int) -> Optional[AnalysisHistory]:
        """
        根据数据库主键 ID 查询单条分析历史记录
        
        由于 query_id 可能重复（批量分析时多条记录共享同一 query_id），
        使用主键 ID 确保精确查询唯一记录。
        
        Args:
            record_id: 分析历史记录的主键 ID
            
        Returns:
            AnalysisHistory 对象，不存在返回 None
        """
        with self.get_session() as session:
            result = session.execute(
                select(AnalysisHistory).where(AnalysisHistory.id == record_id)
            ).scalars().first()
            return result

    def delete_analysis_history_records(self, record_ids: List[int]) -> int:
        """
        删除指定的分析历史记录。

        同时清理依赖这些历史记录的回测结果和分析来源决策信号，避免
        依赖历史记录的派生数据残留。DecisionSignal 的 source_report_id
        允许弱引用，因此这里只清理 source_type=analysis 的真实历史绑定信号。

        Args:
            record_ids: 要删除的历史记录主键 ID 列表

        Returns:
            实际删除的历史记录数量
        """
        ids = sorted({int(record_id) for record_id in record_ids if record_id is not None})
        if not ids:
            return 0

        def _write(session: Session) -> int:
            existing_ids = sorted(
                session.execute(
                    select(AnalysisHistory.id).where(AnalysisHistory.id.in_(ids))
                ).scalars().all()
            )
            if not existing_ids:
                return 0

            linked_signal_ids = sorted(
                session.execute(
                    select(DecisionSignalRecord.id).where(
                        and_(
                            DecisionSignalRecord.source_type == "analysis",
                            DecisionSignalRecord.source_report_id.in_(existing_ids),
                        )
                    )
                ).scalars().all()
            )
            if linked_signal_ids:
                session.execute(
                    delete(DecisionSignalOutcomeRecord).where(
                        DecisionSignalOutcomeRecord.signal_id.in_(linked_signal_ids)
                    )
                )
                session.execute(
                    delete(DecisionSignalFeedbackRecord).where(
                        DecisionSignalFeedbackRecord.signal_id.in_(linked_signal_ids)
                    )
                )
                # paper_signals 引用 signal_id；不一起删会留下孤儿记录，而
                # decision_signals.id 没有 AUTOINCREMENT，被删 id 会被新信号复用，
                # 孤儿记录就会让模拟盘把复用 id 的新信号误判成「已处理」。
                session.execute(
                    delete(PaperSignalRecord).where(PaperSignalRecord.signal_id.in_(linked_signal_ids))
                )
                session.execute(
                    delete(DecisionSignalRecord).where(DecisionSignalRecord.id.in_(linked_signal_ids))
                )
            session.execute(
                delete(BacktestResult).where(BacktestResult.analysis_history_id.in_(existing_ids))
            )
            linked_skill_sample_ids = sorted(
                session.execute(
                    select(SkillOpinionSampleRecord.id).where(
                        SkillOpinionSampleRecord.analysis_history_id.in_(existing_ids)
                    )
                ).scalars().all()
            )
            if linked_skill_sample_ids:
                session.execute(
                    delete(SkillOpinionOutcomeRecord).where(
                        SkillOpinionOutcomeRecord.skill_opinion_sample_id.in_(
                            linked_skill_sample_ids
                        )
                    )
                )
            session.execute(
                delete(SkillOpinionSampleRecord).where(
                    SkillOpinionSampleRecord.analysis_history_id.in_(existing_ids)
                )
            )
            result = session.execute(
                delete(AnalysisHistory).where(AnalysisHistory.id.in_(existing_ids))
            )
            return result.rowcount or 0

        return self._run_write_transaction(
            "delete analysis history records",
            _write,
        )

    def get_distinct_stocks_from_history(
        self,
        start_date: Optional[date] = None,
        end_date: Optional[date] = None,
        limit: int = 200,
        include_market_review: bool = False,
    ) -> List[AnalysisHistory]:
        """
        获取历史记录中的不重复股票列表，每只股票取最新一条记录。

        使用子查询按 code 分组取 MAX(id)，再 JOIN 回查完整记录。
        默认排除大盘复盘，避免混入普通个股栏。

        Args:
            start_date: 开始日期
            end_date: 结束日期
            limit: 最大返回数量
            include_market_review: 是否包含大盘复盘记录

        Returns:
            每条股票最新一条 AnalysisHistory 记录列表
        """
        with self.get_session() as session:
            subq = (
                select(
                    AnalysisHistory.code,
                    func.max(AnalysisHistory.id).label("max_id"),
                )
            )
            if start_date:
                subq = subq.where(
                    AnalysisHistory.created_at >= datetime.combine(start_date, datetime.min.time())
                )
            if end_date:
                subq = subq.where(
                    AnalysisHistory.created_at < datetime.combine(end_date + timedelta(days=1), datetime.min.time())
                )
            if not include_market_review:
                subq = subq.where(
                    and_(
                        AnalysisHistory.code != "MARKET",
                        or_(
                            AnalysisHistory.report_type.is_(None),
                            AnalysisHistory.report_type != "market_review",
                        ),
                    )
                )
            subq = subq.group_by(AnalysisHistory.code).subquery()

            results = (
                session.execute(
                    select(AnalysisHistory)
                    .join(subq, AnalysisHistory.id == subq.c.max_id)
                    .order_by(
                        desc(AnalysisHistory.created_at),
                    )
                    .limit(limit)
                )
                .scalars()
                .all()
            )
            return list(results)

    def get_latest_analysis_by_query_id(
        self,
        query_id: str,
        *,
        code: Optional[str] = None,
        report_type: Optional[str] = None,
    ) -> Optional[AnalysisHistory]:
        """
        根据 query_id 查询最新一条分析历史记录

        query_id 在批量分析时可能重复，故返回最近创建的一条。

        Args:
            query_id: 分析记录关联的 query_id
            code: 可选股票代码过滤，用于区分同一 query_id 下的 MARKET 与个股记录
            report_type: 可选报告类型过滤

        Returns:
            AnalysisHistory 对象，不存在返回 None
        """
        with self.get_session() as session:
            conditions = [AnalysisHistory.query_id == query_id]
            if code:
                conditions.append(AnalysisHistory.code == code)
            if report_type:
                conditions.append(AnalysisHistory.report_type == report_type)

            result = session.execute(
                select(AnalysisHistory)
                .where(and_(*conditions))
                .order_by(desc(AnalysisHistory.created_at))
                .limit(1)
            ).scalars().first()
            return result
    
    def get_data_range(
        self, 
        code: str, 
        start_date: date, 
        end_date: date
    ) -> List[StockDaily]:
        """
        获取指定日期范围的数据
        
        Args:
            code: 股票代码
            start_date: 开始日期
            end_date: 结束日期
            
        Returns:
            StockDaily 对象列表
        """
        with self.get_session() as session:
            results = session.execute(
                select(StockDaily)
                .where(
                    and_(
                        StockDaily.code == code,
                        StockDaily.date >= start_date,
                        StockDaily.date <= end_date
                    )
                )
                .order_by(StockDaily.date)
            ).scalars().all()
            
            return list(results)
    
    def save_daily_data(
        self, 
        df: pd.DataFrame, 
        code: str,
        data_source: str = "Unknown"
    ) -> int:
        """
        保存日线数据到数据库
        
        策略：
        - 按 `(code, date)` 做批量 UPSERT，已存在记录会覆盖更新
        - 同一批次内若存在重复日期，以最后一条记录为准
        - SQLite 分支按 chunk 写入以避免绑定参数上限
        
        Args:
            df: 包含日线数据的 DataFrame
            code: 股票代码
            data_source: 数据来源名称
            
        Returns:
            本次实际新增的记录数（不含更新）
        """
        if df is None or df.empty:
            logger.warning(f"保存数据为空，跳过 {code}")
            return 0

        now = datetime.now()
        records_by_date: Dict[date, Dict[str, Any]] = {}
        for row in df.to_dict(orient='records'):
            row_date = self._normalize_daily_date(row.get('date'))
            records_by_date[row_date] = {
                'code': code,
                'date': row_date,
                'open': self._normalize_sql_value(row.get('open')),
                'high': self._normalize_sql_value(row.get('high')),
                'low': self._normalize_sql_value(row.get('low')),
                'close': self._normalize_sql_value(row.get('close')),
                'volume': self._normalize_sql_value(row.get('volume')),
                'amount': self._normalize_sql_value(row.get('amount')),
                'pct_chg': self._normalize_sql_value(row.get('pct_chg')),
                'ma5': self._normalize_sql_value(row.get('ma5')),
                'ma10': self._normalize_sql_value(row.get('ma10')),
                'ma20': self._normalize_sql_value(row.get('ma20')),
                'volume_ratio': self._normalize_sql_value(row.get('volume_ratio')),
                'data_source': data_source,
                'created_at': now,
                'updated_at': now,
            }

        if not records_by_date:
            return 0

        records = list(records_by_date.values())
        batch_dates = list(records_by_date.keys())

        def _write(session: Session) -> int:
            if self._is_sqlite_engine:
                # SQLite has a per-statement bind-parameter limit (commonly 999).
                # Each record has ~15 columns, so chunk upserts to stay within bounds.
                _SQLITE_CHUNK = 50
                # `_run_write_transaction()` opens SQLite writes with
                # `BEGIN IMMEDIATE`, so existence checks and upsert execute
                # within one stable write window.
                existing_dates = set()
                _COUNT_CHUNK = 500
                for j in range(0, len(batch_dates), _COUNT_CHUNK):
                    chunk_dates = batch_dates[j : j + _COUNT_CHUNK]
                    if not chunk_dates:
                        continue
                    existing_dates.update(
                        session.execute(
                            select(StockDaily.date).where(
                                and_(
                                    StockDaily.code == code,
                                    StockDaily.date.in_(chunk_dates),
                                )
                            )
                        ).scalars().all()
                    )
                new_records = [
                    record for record in records if record['date'] not in existing_dates
                ]
                for i in range(0, len(records), _SQLITE_CHUNK):
                    chunk = records[i : i + _SQLITE_CHUNK]
                    stmt = sqlite_insert(StockDaily).values(chunk)
                    excluded = stmt.excluded
                    session.execute(
                        stmt.on_conflict_do_update(
                            index_elements=['code', 'date'],
                            set_={
                                'open': excluded.open,
                                'high': excluded.high,
                                'low': excluded.low,
                                'close': excluded.close,
                                'volume': excluded.volume,
                                'amount': excluded.amount,
                                'pct_chg': excluded.pct_chg,
                                'ma5': excluded.ma5,
                                'ma10': excluded.ma10,
                                'ma20': excluded.ma20,
                                'volume_ratio': excluded.volume_ratio,
                                'data_source': excluded.data_source,
                                'updated_at': excluded.updated_at,
                            },
                        )
                    )
                return len(new_records)
            else:
                existing_rows = {
                    row.date: row
                    for row in session.execute(
                        select(StockDaily).where(
                            and_(
                                StockDaily.code == code,
                                StockDaily.date.in_(batch_dates),
                            )
                        )
                    ).scalars().all()
                }
                new_count = 0
                for record in records:
                    existing = existing_rows.get(record['date'])
                    if existing is None:
                        session.add(StockDaily(**record))
                        new_count += 1
                        continue
                    existing.open = record['open']
                    existing.high = record['high']
                    existing.low = record['low']
                    existing.close = record['close']
                    existing.volume = record['volume']
                    existing.amount = record['amount']
                    existing.pct_chg = record['pct_chg']
                    existing.ma5 = record['ma5']
                    existing.ma10 = record['ma10']
                    existing.ma20 = record['ma20']
                    existing.volume_ratio = record['volume_ratio']
                    existing.data_source = record['data_source']
                    existing.updated_at = record['updated_at']
                return new_count

        try:
            saved_count = self._run_write_transaction(
                f"save_daily_data[{code}]",
                _write,
            )
            logger.info(f"保存 {code} 数据成功，新增 {saved_count} 条")
            return saved_count
        except Exception as e:
            logger.error(f"保存 {code} 数据失败: {e}")
            raise
    
    def get_analysis_context(
        self, 
        code: str,
        target_date: Optional[date] = None
    ) -> Optional[Dict[str, Any]]:
        """
        获取分析所需的上下文数据
        
        返回今日数据 + 昨日数据的对比信息
        
        Args:
            code: 股票代码
            target_date: 目标日期（默认今天）
            
        Returns:
            包含今日数据、昨日对比等信息的字典
        """
        if target_date is None:
            target_date = date.today()
        # 注意：尽管入参提供了 target_date，但当前实现实际使用的是“最新两天数据”（get_latest_data），
        # 并不会按 target_date 精确取当日/前一交易日的上下文。
        # 因此若未来需要支持“按历史某天复盘/重算”的可解释性，这里需要调整。
        # 该行为目前保留（按需求不改逻辑）。
        
        # 获取最近2天数据
        recent_data = self.get_latest_data(code, days=2)
        
        if not recent_data:
            logger.warning(f"未找到 {code} 的数据")
            return None
        
        today_data = recent_data[0]
        yesterday_data = recent_data[1] if len(recent_data) > 1 else None
        
        context = {
            'code': code,
            'date': today_data.date.isoformat(),
            'today': today_data.to_dict(),
        }
        
        if yesterday_data:
            context['yesterday'] = yesterday_data.to_dict()
            
            # 计算相比昨日的变化
            if yesterday_data.volume and yesterday_data.volume > 0:
                context['volume_change_ratio'] = round(
                    today_data.volume / yesterday_data.volume, 2
                )
            
            if yesterday_data.close and yesterday_data.close > 0:
                context['price_change_ratio'] = round(
                    (today_data.close - yesterday_data.close) / yesterday_data.close * 100, 2
                )
            
            # 均线形态判断
            context['ma_status'] = self._analyze_ma_status(today_data)
        
        return context
    
    def _analyze_ma_status(self, data: StockDaily) -> str:
        """
        分析均线形态
        
        判断条件：
        - 多头排列：close > ma5 > ma10 > ma20
        - 空头排列：close < ma5 < ma10 < ma20
        - 震荡整理：其他情况
        """
        # 注意：这里的均线形态判断基于“close/ma5/ma10/ma20”静态比较，
        # 未考虑均线拐点、斜率、或不同数据源复权口径差异。
        # 该行为目前保留（按需求不改逻辑）。
        close = data.close or 0
        ma5 = data.ma5 or 0
        ma10 = data.ma10 or 0
        ma20 = data.ma20 or 0
        
        if close > ma5 > ma10 > ma20 > 0:
            return "多头排列 📈"
        elif close < ma5 < ma10 < ma20 and ma20 > 0:
            return "空头排列 📉"
        elif close > ma5 and ma5 > ma10:
            return "短期向好 🔼"
        elif close < ma5 and ma5 < ma10:
            return "短期走弱 🔽"
        else:
            return "震荡整理 ↔️"

    @staticmethod
    def _parse_published_date(value: Optional[str]) -> Optional[datetime]:
        """
        解析发布时间字符串（失败返回 None）
        """
        if not value:
            return None

        if isinstance(value, datetime):
            return value

        text = str(value).strip()
        if not text:
            return None

        # 优先尝试 ISO 格式
        try:
            return datetime.fromisoformat(text)
        except ValueError:
            pass

        for fmt in (
            "%Y-%m-%d %H:%M:%S",
            "%Y-%m-%d %H:%M",
            "%Y-%m-%d",
            "%Y/%m/%d %H:%M:%S",
            "%Y/%m/%d %H:%M",
            "%Y/%m/%d",
        ):
            try:
                return datetime.strptime(text, fmt)
            except ValueError:
                continue

        return None

    @staticmethod
    def _safe_json_dumps(data: Any) -> str:
        """
        安全序列化为 JSON 字符串
        """
        try:
            return json.dumps(data, ensure_ascii=False, default=str)
        except Exception:
            return json.dumps(str(data), ensure_ascii=False)

    @staticmethod
    def _build_raw_result(result: Any) -> Dict[str, Any]:
        """
        生成完整分析结果字典
        """
        data = result.to_dict() if hasattr(result, "to_dict") else {}
        data.update({
            'data_sources': getattr(result, 'data_sources', ''),
            'raw_response': getattr(result, 'raw_response', None),
        })
        return data

    @staticmethod
    def _parse_sniper_value(value: Any) -> Optional[float]:
        return parse_sniper_value(value)

    def _extract_sniper_points(self, result: Any) -> Dict[str, Optional[float]]:
        """Extract normalized sniper point values from an AnalysisResult."""

        return extract_sniper_points(result)

    @staticmethod
    def _build_fallback_url_key(
        code: str,
        title: str,
        source: str,
        published_date: Optional[datetime]
    ) -> str:
        """
        生成无 URL 时的去重键（确保稳定且较短）
        """
        date_str = published_date.isoformat() if published_date else ""
        raw_key = f"{code}|{title}|{source}|{date_str}"
        digest = hashlib.md5(raw_key.encode("utf-8")).hexdigest()
        return f"no-url:{code}:{digest}"

    def save_conversation_message(self, session_id: str, role: str, content: str) -> int:
        """
        保存 Agent 对话消息
        """
        with self.session_scope() as session:
            msg = ConversationMessage(
                session_id=session_id,
                role=role,
                content=content
            )
            session.add(msg)
            session.flush()
            return int(msg.id)

    def seed_proactive_conversation_message(
        self,
        session_id: str,
        *,
        content: str,
        metadata: Dict[str, Any],
        session_title: Optional[str] = None,
        active_stock_code: Optional[str] = None,
        active_stock_name: Optional[str] = None,
    ) -> Tuple[int, bool]:
        """Atomically seed one proactive assistant message with its metadata.

        When ``session_title`` or ``active_stock_code`` is provided, the
        matching ``conversation_session_meta`` state is written in the same
        transaction as the message and metadata. Existing assistant messages
        make the call idempotent: ``created=False`` is returned without
        overwriting any message, metadata or session state.
        """
        encoded = json.dumps(metadata, ensure_ascii=False)
        cleaned_title = session_title.strip() if isinstance(session_title, str) else None
        if not cleaned_title:
            cleaned_title = None
        has_session_meta_update = (
            session_title is not None
            or active_stock_code is not None
            or active_stock_name is not None
        )

        def _seed(session: Session) -> Tuple[int, bool]:
            existing_id = session.execute(
                select(ConversationMessage.id)
                .where(
                    ConversationMessage.session_id == session_id,
                    ConversationMessage.role == "assistant",
                )
                .order_by(ConversationMessage.id.asc())
                .limit(1)
            ).scalar_one_or_none()
            if existing_id is not None:
                return int(existing_id), False
            msg = ConversationMessage(
                session_id=session_id,
                role="assistant",
                content=content,
            )
            session.add(msg)
            session.flush()
            session.add(
                ConversationMessageMetadata(
                    message_id=int(msg.id),
                    session_id=session_id,
                    metadata_json=encoded,
                )
            )
            if has_session_meta_update:
                session_meta = session.get(ConversationSessionMeta, session_id)
                if session_meta is None:
                    session.add(
                        ConversationSessionMeta(
                            session_id=session_id,
                            active_stock_code=active_stock_code,
                            active_stock_name=active_stock_name,
                            custom_title=cleaned_title,
                            pinned=False,
                        )
                    )
                else:
                    if session_title is not None:
                        session_meta.custom_title = cleaned_title
                    if active_stock_code is not None or active_stock_name is not None:
                        session_meta.active_stock_code = active_stock_code
                        session_meta.active_stock_name = active_stock_name
            return int(msg.id), True

        return self._run_write_transaction(
            f"seed_proactive_conversation_message[{session_id}]",
            _seed,
        )

    def save_conversation_user_turn(
        self,
        session_id: str,
        content: str,
        selected_skill_ids: Optional[List[str]] = None,
    ) -> int:
        """Persist a user message and an optional session Skill selection atomically."""
        with self.session_scope() as session:
            msg = ConversationMessage(
                session_id=session_id,
                role="user",
                content=content,
            )
            session.add(msg)
            session.flush()

            if selected_skill_ids is not None:
                now = datetime.now()
                values = {
                    "session_id": session_id,
                    "selected_skill_ids_json": json.dumps(selected_skill_ids, ensure_ascii=False),
                    "created_at": now,
                    "updated_at": now,
                }
                stmt = sqlite_insert(ConversationSessionState).values(**values)
                session.execute(
                    stmt.on_conflict_do_update(
                        index_elements=["session_id"],
                        set_={
                            "selected_skill_ids_json": values["selected_skill_ids_json"],
                            "updated_at": now,
                        },
                    )
                )

            return int(msg.id)

    def get_conversation_session_selected_skill_ids(
        self,
        session_id: str,
    ) -> Optional[List[str]]:
        """Return the saved Skill selection, or None when the session has no state row."""
        with self.session_scope() as session:
            state = session.get(ConversationSessionState, session_id)
            if state is None:
                return None
            return json.loads(state.selected_skill_ids_json)

    def save_conversation_message_metadata(
        self,
        session_id: str,
        message_id: int,
        metadata: Dict[str, Any],
    ) -> None:
        """Upsert structured metadata for one persisted Agent chat message."""
        encoded = json.dumps(metadata, ensure_ascii=False)
        normalized_message_id = int(message_id)
        with self.session_scope() as session:
            row = session.get(ConversationMessageMetadata, normalized_message_id)
            if row is None:
                session.add(
                    ConversationMessageMetadata(
                        message_id=normalized_message_id,
                        session_id=session_id,
                        metadata_json=encoded,
                    )
                )
            else:
                row.session_id = session_id
                row.metadata_json = encoded

    def get_conversation_message_metadata_map(
        self,
        session_id: str,
        message_ids: Optional[Iterable[int]] = None,
    ) -> Dict[int, Dict[str, Any]]:
        """Return metadata keyed by message id for a session (or a subset of ids)."""
        result: Dict[int, Dict[str, Any]] = {}
        with self.session_scope() as session:
            stmt = select(ConversationMessageMetadata).where(
                ConversationMessageMetadata.session_id == session_id
            )
            if message_ids is not None:
                ids = [int(item) for item in message_ids]
                if not ids:
                    return result
                stmt = stmt.where(ConversationMessageMetadata.message_id.in_(ids))
            rows = session.execute(stmt).scalars().all()
            for row in rows:
                try:
                    parsed = json.loads(row.metadata_json)
                except (TypeError, ValueError) as exc:
                    logger.warning(
                        "Ignoring invalid conversation message metadata for message %s: %s",
                        row.message_id,
                        exc,
                    )
                    continue
                if isinstance(parsed, dict):
                    result[int(row.message_id)] = parsed
        return result

    def get_conversation_message_by_id(self, message_id: int) -> Optional[Dict[str, Any]]:
        """Return one persisted conversation message (used to validate feedback targets)."""
        try:
            normalized_id = int(message_id)
        except (TypeError, ValueError):
            return None
        with self.session_scope() as session:
            row = session.get(ConversationMessage, normalized_id)
            if row is None:
                return None
            return {
                "id": int(row.id),
                "session_id": row.session_id,
                "role": row.role,
                "content": row.content,
                "created_at": row.created_at.isoformat() if row.created_at else None,
            }

    @staticmethod
    def _agent_memory_to_dict(row: AgentUserMemory) -> Dict[str, Any]:
        return {
            "id": int(row.id),
            "category": str(row.category or "preference"),
            "content": str(row.content or ""),
            "created_at": row.created_at.isoformat() if row.created_at else None,
            "updated_at": row.updated_at.isoformat() if row.updated_at else None,
        }

    def list_agent_memories(self, limit: int = 100) -> List[Dict[str, Any]]:
        """List user-maintained long-term memories, newest first."""
        with self.session_scope() as session:
            rows = session.execute(
                select(AgentUserMemory)
                .order_by(desc(AgentUserMemory.updated_at), desc(AgentUserMemory.id))
                .limit(max(1, min(int(limit), 200)))
            ).scalars().all()
            return [self._agent_memory_to_dict(row) for row in rows]

    def count_agent_memories(self) -> int:
        with self.session_scope() as session:
            return int(
                session.execute(select(func.count(AgentUserMemory.id))).scalar() or 0
            )

    def create_agent_memory(self, *, category: str, content: str) -> Dict[str, Any]:
        with self.session_scope() as session:
            row = AgentUserMemory(category=str(category), content=str(content))
            session.add(row)
            session.flush()
            return self._agent_memory_to_dict(row)

    def update_agent_memory(
        self,
        memory_id: int,
        *,
        category: Optional[str] = None,
        content: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        with self.session_scope() as session:
            row = session.get(AgentUserMemory, int(memory_id))
            if row is None:
                return None
            if category is not None:
                row.category = str(category)
            if content is not None:
                row.content = str(content)
            session.flush()
            return self._agent_memory_to_dict(row)

    def delete_agent_memory(self, memory_id: int) -> bool:
        with self.session_scope() as session:
            row = session.get(AgentUserMemory, int(memory_id))
            if row is None:
                return False
            session.delete(row)
            return True

    def clear_agent_memories(self, category: Optional[str] = None) -> int:
        with self.session_scope() as session:
            stmt = delete(AgentUserMemory)
            if category is not None:
                stmt = stmt.where(AgentUserMemory.category == str(category))
            result = session.execute(stmt)
            return int(result.rowcount or 0)

    @staticmethod
    def _agent_feedback_to_dict(row: AgentMessageFeedback) -> Dict[str, Any]:
        return {
            "message_id": int(row.message_id),
            "session_id": row.session_id,
            "rating": str(row.rating),
            "reason_code": row.reason_code,
            "comment": row.comment,
            "created_at": row.created_at.isoformat() if row.created_at else None,
            "updated_at": row.updated_at.isoformat() if row.updated_at else None,
        }

    def upsert_agent_message_feedback(
        self,
        *,
        session_id: str,
        message_id: int,
        rating: str,
        reason_code: Optional[str] = None,
        comment: Optional[str] = None,
    ) -> Dict[str, Any]:
        normalized_id = int(message_id)
        with self.session_scope() as session:
            row = session.get(AgentMessageFeedback, normalized_id)
            if row is None:
                row = AgentMessageFeedback(
                    message_id=normalized_id,
                    session_id=session_id,
                    rating=rating,
                    reason_code=reason_code,
                    comment=comment,
                )
                session.add(row)
            else:
                row.session_id = session_id
                row.rating = rating
                row.reason_code = reason_code
                row.comment = comment
            session.flush()
            return self._agent_feedback_to_dict(row)

    def delete_agent_message_feedback(self, message_id: int) -> bool:
        with self.session_scope() as session:
            row = session.get(AgentMessageFeedback, int(message_id))
            if row is None:
                return False
            session.delete(row)
            return True

    def get_agent_message_feedback_map(
        self,
        session_id: str,
        message_ids: Optional[Iterable[int]] = None,
    ) -> Dict[int, Dict[str, Any]]:
        result: Dict[int, Dict[str, Any]] = {}
        with self.session_scope() as session:
            stmt = select(AgentMessageFeedback).where(
                AgentMessageFeedback.session_id == session_id
            )
            if message_ids is not None:
                ids = [int(item) for item in message_ids]
                if not ids:
                    return result
                stmt = stmt.where(AgentMessageFeedback.message_id.in_(ids))
            rows = session.execute(stmt).scalars().all()
            for row in rows:
                result[int(row.message_id)] = self._agent_feedback_to_dict(row)
        return result

    def get_conversation_session_meta(self, session_id: str) -> Dict[str, Any]:
        """Return persisted session UI state, using defaults when no row exists."""
        with self.session_scope() as session:
            row = session.get(ConversationSessionMeta, session_id)
            if row is None:
                return {
                    "active_stock_code": None,
                    "active_stock_name": None,
                    "custom_title": None,
                    "pinned": False,
                }
            return {
                "active_stock_code": row.active_stock_code,
                "active_stock_name": row.active_stock_name,
                "custom_title": row.custom_title,
                "pinned": bool(row.pinned),
            }

    def set_conversation_session_active_stock(
        self,
        session_id: str,
        stock_code: Optional[str],
        stock_name: Optional[str] = None,
    ) -> None:
        """Upsert the active stock for a session without clobbering title/pin state."""
        with self.session_scope() as session:
            row = session.get(ConversationSessionMeta, session_id)
            if row is None:
                row = ConversationSessionMeta(
                    session_id=session_id,
                    active_stock_code=stock_code,
                    active_stock_name=stock_name,
                    custom_title=None,
                    pinned=False,
                )
                session.add(row)
            else:
                row.active_stock_code = stock_code
                row.active_stock_name = stock_name

    def update_conversation_session_title(
        self,
        session_id: str,
        title: Optional[str],
    ) -> None:
        """Upsert a custom title; blank or None clears it."""
        cleaned = title.strip() if isinstance(title, str) else None
        if not cleaned:
            cleaned = None
        with self.session_scope() as session:
            row = session.get(ConversationSessionMeta, session_id)
            if row is None:
                session.add(
                    ConversationSessionMeta(
                        session_id=session_id,
                        custom_title=cleaned,
                        pinned=False,
                    )
                )
            else:
                row.custom_title = cleaned

    def set_conversation_session_pinned(self, session_id: str, pinned: bool) -> None:
        """Upsert the pinned flag for a session."""
        with self.session_scope() as session:
            row = session.get(ConversationSessionMeta, session_id)
            if row is None:
                session.add(
                    ConversationSessionMeta(
                        session_id=session_id,
                        custom_title=None,
                        pinned=bool(pinned),
                    )
                )
            else:
                row.pinned = bool(pinned)

    def get_conversation_history(self, session_id: str, limit: int = 20) -> List[Dict[str, Any]]:
        """
        获取 Agent 对话历史
        """
        with self.session_scope() as session:
            stmt = select(ConversationMessage).filter(
                ConversationMessage.session_id == session_id
            ).order_by(ConversationMessage.created_at.desc()).limit(limit)
            messages = session.execute(stmt).scalars().all()

            # 倒序返回，保证时间顺序
            return [{"role": msg.role, "content": msg.content} for msg in reversed(messages)]

    def get_visible_conversation_messages(self, session_id: str, limit: Optional[int] = None) -> List[Dict[str, Any]]:
        """Return visible user/assistant conversation messages in chronological order."""
        with self.session_scope() as session:
            stmt = (
                select(ConversationMessage)
                .where(
                    and_(
                        ConversationMessage.session_id == session_id,
                        ConversationMessage.role.in_(["user", "assistant"]),
                    )
                )
                .order_by(ConversationMessage.created_at, ConversationMessage.id)
            )
            if limit is not None:
                stmt = (
                    stmt.order_by(None)
                    .order_by(ConversationMessage.created_at.desc(), ConversationMessage.id.desc())
                    .limit(limit)
                )
            messages = session.execute(stmt).scalars().all()
            if limit is not None:
                messages = list(reversed(messages))
            return [
                {
                    "id": msg.id,
                    "role": msg.role,
                    "content": msg.content,
                    "created_at": msg.created_at,
                }
                for msg in messages
                if msg.content
            ]

    def get_conversation_summary(self, session_id: str) -> Optional[Dict[str, Any]]:
        """Return the rolling summary for a conversation session, if present."""
        with self.session_scope() as session:
            stmt = select(ConversationSummary).where(
                ConversationSummary.session_id == session_id
            )
            row = session.execute(stmt).scalar_one_or_none()
            if row is None:
                return None
            return {
                "id": row.id,
                "session_id": row.session_id,
                "summary": row.summary,
                "covered_message_id": row.covered_message_id,
                "source_message_count": row.source_message_count,
                "estimated_tokens": row.estimated_tokens,
                "created_at": row.created_at,
                "updated_at": row.updated_at,
            }

    def save_agent_provider_turn(
        self,
        *,
        session_id: str,
        run_id: str,
        provider: str,
        model: str,
        anchor_user_message_id: int,
        anchor_assistant_message_id: int,
        messages: List[Dict[str, Any]],
        contains_reasoning: bool,
        contains_tool_calls: bool,
        contains_thinking_blocks: bool,
        must_roundtrip: bool,
        estimated_tokens: int,
    ) -> int:
        """Persist one provider protocol trace and enforce per-model retention."""
        with self.session_scope() as session:
            row = AgentProviderTurn(
                session_id=session_id,
                run_id=run_id,
                provider=provider,
                model=model,
                anchor_user_message_id=int(anchor_user_message_id or 0),
                anchor_assistant_message_id=int(anchor_assistant_message_id or 0),
                messages_json=json.dumps(messages or [], ensure_ascii=False, default=str),
                contains_reasoning=bool(contains_reasoning),
                contains_tool_calls=bool(contains_tool_calls),
                contains_thinking_blocks=bool(contains_thinking_blocks),
                must_roundtrip=bool(must_roundtrip),
                estimated_tokens=int(estimated_tokens or 0),
            )
            session.add(row)
            session.flush()
            row_id = int(row.id)
            if row.must_roundtrip:
                self._trim_agent_provider_turns(
                    session=session,
                    session_id=session_id,
                    provider=provider,
                    model=model,
                    keep=PROVIDER_TRACE_RETENTION_LIMIT,
                )
            return row_id

    def get_agent_provider_turns(
        self,
        session_id: str,
        *,
        provider: Optional[str] = None,
        model: Optional[str] = None,
        must_roundtrip_only: bool = True,
    ) -> List[Dict[str, Any]]:
        """Return provider trace turns in chronological order."""
        with self.session_scope() as session:
            conditions = [AgentProviderTurn.session_id == session_id]
            if provider:
                conditions.append(AgentProviderTurn.provider == provider)
            if model:
                conditions.append(AgentProviderTurn.model == model)
            if must_roundtrip_only:
                conditions.append(AgentProviderTurn.must_roundtrip.is_(True))
            stmt = (
                select(AgentProviderTurn)
                .where(and_(*conditions))
                .order_by(AgentProviderTurn.created_at, AgentProviderTurn.id)
            )
            rows = session.execute(stmt).scalars().all()
            result = []
            for row in rows:
                try:
                    messages = json.loads(row.messages_json or "[]")
                except json.JSONDecodeError as exc:
                    logger.warning(
                        "Invalid provider trace messages_json skipped for session %s turn %s: %s",
                        row.session_id,
                        row.id,
                        exc,
                    )
                    messages = []
                result.append({
                    "id": row.id,
                    "session_id": row.session_id,
                    "run_id": row.run_id,
                    "provider": row.provider,
                    "model": row.model,
                    "anchor_user_message_id": row.anchor_user_message_id,
                    "anchor_assistant_message_id": row.anchor_assistant_message_id,
                    "messages": messages if isinstance(messages, list) else [],
                    "messages_json": row.messages_json,
                    "contains_reasoning": row.contains_reasoning,
                    "contains_tool_calls": row.contains_tool_calls,
                    "contains_thinking_blocks": row.contains_thinking_blocks,
                    "must_roundtrip": row.must_roundtrip,
                    "estimated_tokens": row.estimated_tokens,
                    "created_at": row.created_at,
                })
            return result

    def _trim_agent_provider_turns(
        self,
        *,
        session: Session,
        session_id: str,
        provider: str,
        model: str,
        keep: int,
    ) -> int:
        old_ids_stmt = (
            select(AgentProviderTurn.id)
            .where(
                and_(
                    AgentProviderTurn.session_id == session_id,
                    AgentProviderTurn.provider == provider,
                    AgentProviderTurn.model == model,
                    AgentProviderTurn.must_roundtrip.is_(True),
                )
            )
            .order_by(AgentProviderTurn.created_at.desc(), AgentProviderTurn.id.desc())
            .offset(max(0, int(keep)))
        )
        old_ids = list(session.execute(old_ids_stmt).scalars().all())
        if not old_ids:
            return 0
        result = session.execute(
            delete(AgentProviderTurn).where(AgentProviderTurn.id.in_(old_ids))
        )
        return int(result.rowcount or 0)

    def upsert_conversation_summary(
        self,
        session_id: str,
        summary: str,
        covered_message_id: int,
        source_message_count: int,
        estimated_tokens: int,
        *,
        require_existing_message: bool = False,
    ) -> None:
        """Create or update the rolling summary for a conversation session.

        ``require_existing_message`` guards background prewarm against writing a
        stale summary after its session was deleted (and possibly recreated):
        the covered message must still exist in this session.
        """
        with self.session_scope() as session:
            if require_existing_message:
                covered_id = int(covered_message_id or 0)
                still_exists = session.execute(
                    select(ConversationMessage.id)
                    .where(
                        ConversationMessage.session_id == session_id,
                        ConversationMessage.id == covered_id,
                    )
                    .limit(1)
                ).scalar()
                if still_exists is None:
                    logger.info(
                        "Skipping stale conversation summary for session %s "
                        "(covered message %s no longer exists)",
                        session_id,
                        covered_id,
                    )
                    return
            now = datetime.now()
            values = {
                "session_id": session_id,
                "summary": summary,
                "covered_message_id": int(covered_message_id or 0),
                "source_message_count": int(source_message_count or 0),
                "estimated_tokens": int(estimated_tokens or 0),
                "updated_at": now,
            }
            stmt = sqlite_insert(ConversationSummary).values(**values)
            session.execute(
                stmt.on_conflict_do_update(
                    index_elements=["session_id"],
                    set_=values,
                )
            )

    def delete_conversation_summary(self, session_id: str) -> int:
        """Delete the rolling summary for a conversation session, if present."""
        with self.session_scope() as session:
            result = session.execute(
                delete(ConversationSummary).where(
                    ConversationSummary.session_id == session_id
                )
            )
            return int(result.rowcount or 0)

    def conversation_session_exists(self, session_id: str) -> bool:
        """Return True when at least one message exists for the given session."""
        with self.session_scope() as session:
            stmt = (
                select(ConversationMessage.id)
                .where(ConversationMessage.session_id == session_id)
                .limit(1)
            )
            return session.execute(stmt).scalar() is not None

    # 带图的那一轮持久化的用户消息**就是**注入后的文本（`【图片内容】…【用户问题】…`，
    # 见设计 §9.1 的哨兵约定），所以标题不能直接截前 60 字：那会变成
    # 「【图片内容】」+ 视觉模型对图的描述，而不是用户问的那句话。只派生标题，不改持久化。
    _INJECTED_QUESTION_MARKER = "【用户问题】"
    # 与 `chat_image_context._render_block` 写进块首的哨兵、以及前端折叠用的那个前缀
    # 是同一个（设计 §9.1：哨兵必须在注入时就存在，事后无法追溯）。
    _IMAGE_BLOCK_SENTINEL = "【图片内容】"

    @staticmethod
    def _format_search_snippet(text: Optional[str], query: str) -> Optional[str]:
        """Build a compact, Markdown-light snippet around the search hit."""
        raw = str(text or "")
        cleaned = raw
        cleaned = re.sub(r"```[A-Za-z0-9_-]*\n?", "", cleaned)
        cleaned = re.sub(r"`([^`]*)`", r"\1", cleaned)
        cleaned = re.sub(r"!\[([^\]]*)\]\([^)]*\)", r"\1", cleaned)
        cleaned = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", cleaned)
        cleaned = re.sub(r"\*\*([^*]+)\*\*", r"\1", cleaned)
        cleaned = re.sub(r"__([^_]+)__", r"\1", cleaned)
        cleaned = re.sub(r"(?m)^\s{0,3}#{1,6}\s*", "", cleaned)
        cleaned = re.sub(r"(?m)^\s{0,3}>\s?", "", cleaned)
        cleaned = cleaned.replace("**", "").replace("`", "")
        cleaned = " ".join(cleaned.split())
        if not cleaned:
            return None
        lowered_content = cleaned.lower()
        lowered_query = query.strip().lower()
        hit_index = lowered_content.find(lowered_query) if lowered_query else -1
        if hit_index < 0:
            return cleaned[:160]
        radius = 48
        start = max(0, hit_index - radius)
        end = min(len(cleaned), hit_index + len(lowered_query) + radius)
        return (
            ("…" if start > 0 else "")
            + cleaned[start:end]
            + ("…" if end < len(cleaned) else "")
        )

    @staticmethod
    def _session_title_from_message(text: Optional[str]) -> str:
        """从第一条用户消息派生会话标题，剥掉贴图注入的脚手架。

        含 `【用户问题】` 时取其后**第一行**：`agent.py` 在注入块之后又追加了一次用户原话
        （注入文本形如 `…【用户问题】<原话>\\n<原话>`），整段取下来会把换行与重复的原话
        一起带进标题。

        只贴图不说话时块里没有 `【用户问题】`（用户没打字就没有这一行），此时按哨兵剥掉
        首行，否则标题会停在「【图片内容】」这一句哨兵上——那正是这条派生规则要消掉的污染。
        既不含标记、也不以哨兵开头的轮次（普通文字消息）原样截断。
        """
        marker = DatabaseManager._INJECTED_QUESTION_MARKER
        sentinel = DatabaseManager._IMAGE_BLOCK_SENTINEL
        if text and marker in text:
            text = text.split(marker, 1)[1].split("\n", 1)[0].strip()
        elif text and text.startswith(sentinel):
            text = text[len(sentinel):].strip()
        return (text or "新对话")[:60]

    def has_proactive_brief_run(self, brief_date: str, slot: str) -> bool:
        """Return whether a proactive brief already ran for the date + slot."""
        with self.session_scope() as session:
            row = session.execute(
                select(ProactiveBriefRun.id)
                .where(
                    and_(
                        ProactiveBriefRun.brief_date == brief_date,
                        ProactiveBriefRun.slot == slot,
                    )
                )
                .limit(1)
            ).first()
            return row is not None

    def save_proactive_brief_run(
        self,
        brief_date: str,
        slot: str,
        session_id: str,
        message_id: Optional[int] = None,
    ) -> None:
        """Record a brief run; duplicate date + slot is a no-op."""
        with self.session_scope() as session:
            stmt = sqlite_insert(ProactiveBriefRun).values(
                brief_date=brief_date,
                slot=slot,
                session_id=session_id,
                message_id=message_id,
            ).on_conflict_do_nothing(
                index_elements=['brief_date', 'slot'],
            )
            session.execute(stmt)

    def has_event_agent_run(self, event_key: str) -> bool:
        """Return whether an event was already analyzed by the Agent."""
        with self.session_scope() as session:
            row = session.execute(
                select(EventAgentRun.id)
                .where(EventAgentRun.event_key == event_key)
                .limit(1)
            ).first()
            return row is not None

    def save_event_agent_run(
        self,
        event_key: str,
        stock_code: str,
        event_type: str,
        message_id: Optional[int] = None,
    ) -> None:
        """Record a processed event; duplicate event_key is a no-op."""
        with self.session_scope() as session:
            stmt = sqlite_insert(EventAgentRun).values(
                event_key=event_key,
                stock_code=stock_code,
                event_type=event_type,
                message_id=message_id,
            ).on_conflict_do_nothing(index_elements=['event_key'])
            session.execute(stmt)

    def get_known_fund_codes(self) -> set[str]:
        """Return known 6-digit OTC fund codes from positions and NAV reviews."""
        codes: set[str] = set()
        with self.session_scope() as session:
            position_symbols = session.execute(
                select(PortfolioPosition.symbol).where(PortfolioPosition.quantity > 0)
            ).scalars().all()
            review_codes = session.execute(
                select(FundNavReviewRecord.fund_code).distinct()
            ).scalars().all()
        for symbol in position_symbols:
            raw = str(symbol or "").strip()
            if not raw.lower().startswith("fund:"):
                continue
            digits = raw.split(":", 1)[1].strip()
            if len(digits) == 6 and digits.isdigit():
                codes.add(digits)
        for code in review_codes:
            raw = str(code or "").strip()
            if raw.lower().startswith("fund:"):
                raw = raw.split(":", 1)[1].strip()
            if len(raw) == 6 and raw.isdigit():
                codes.add(raw)
        return codes

    def save_proactive_message(self, message_type: str, title: str, content: str) -> int:
        with self.session_scope() as session:
            message = ProactiveMessage(
                message_type=str(message_type or "unknown"),
                title=str(title or "")[:200],
                content=content,
            )
            session.add(message)
            session.flush()
            return int(message.id)

    def list_proactive_messages(
        self,
        message_types: List[str],
        limit: int = 100,
        offset: int = 0,
        message_id: Optional[int] = None,
        unread_only: bool = False,
    ) -> List[Dict[str, Any]]:
        """Return proactive messages with their read timestamps.

        ``unread_only`` filters in SQL before pagination so an unread message
        older than the newest page is still returned.
        """
        if not message_types:
            return []
        with self.session_scope() as session:
            stmt = (
                select(ProactiveMessage, ProactiveInboxRead.read_at)
                .outerjoin(
                    ProactiveInboxRead,
                    ProactiveMessage.id == ProactiveInboxRead.message_id,
                )
                .where(ProactiveMessage.message_type.in_(message_types))
            )
            if message_id is not None:
                stmt = stmt.where(ProactiveMessage.id == int(message_id))
            if unread_only:
                stmt = stmt.where(ProactiveInboxRead.read_at.is_(None))
            stmt = (
                stmt.order_by(desc(ProactiveMessage.created_at))
                .offset(max(0, int(offset)))
                .limit(limit)
            )
            rows = session.execute(stmt).all()
            return [
                {
                    "id": int(message.id),
                    "message_type": message.message_type,
                    "title": message.title,
                    "content": message.content,
                    "created_at": message.created_at.isoformat() if message.created_at else None,
                    "read_at": read_at.isoformat() if read_at else None,
                }
                for message, read_at in rows
            ]

    def count_unread_proactive_inbox(self, message_types: List[str]) -> int:
        if not message_types:
            return 0
        with self.session_scope() as session:
            read_ids = select(ProactiveInboxRead.message_id)
            stmt = (
                select(func.count(ProactiveMessage.id))
                .where(
                    and_(
                        ProactiveMessage.message_type.in_(message_types),
                        ~ProactiveMessage.id.in_(read_ids),
                    )
                )
            )
            return int(session.execute(stmt).scalar() or 0)

    def count_proactive_messages(
        self,
        message_types: List[str],
        *,
        message_id: Optional[int] = None,
        unread_only: bool = False,
    ) -> int:
        """Count proactive messages matching the same filters as list_proactive_messages."""
        if not message_types:
            return 0
        with self.session_scope() as session:
            stmt = select(func.count(ProactiveMessage.id)).where(
                ProactiveMessage.message_type.in_(message_types)
            )
            if message_id is not None:
                stmt = stmt.where(ProactiveMessage.id == int(message_id))
            if unread_only:
                read_ids = select(ProactiveInboxRead.message_id)
                stmt = stmt.where(~ProactiveMessage.id.in_(read_ids))
            return int(session.execute(stmt).scalar() or 0)

    def get_proactive_inbox_counts(self, message_types: List[str]) -> Dict[str, Any]:
        """Return total/unread counts per inbox type for summaries and filters."""
        by_type = {
            str(message_type): {"total": 0, "unread": 0}
            for message_type in message_types
        }
        if not message_types:
            return {"total": 0, "unread": 0, "by_type": by_type}
        with self.session_scope() as session:
            stmt = (
                select(
                    ProactiveMessage.message_type,
                    func.count(ProactiveMessage.id),
                    func.count(ProactiveInboxRead.message_id),
                )
                .outerjoin(
                    ProactiveInboxRead,
                    ProactiveMessage.id == ProactiveInboxRead.message_id,
                )
                .where(ProactiveMessage.message_type.in_(message_types))
                .group_by(ProactiveMessage.message_type)
            )
            total = 0
            unread_total = 0
            for message_type, total_count, read_count in session.execute(stmt).all():
                total_i = int(total_count or 0)
                read_i = int(read_count or 0)
                unread_i = max(0, total_i - read_i)
                by_type[str(message_type)] = {"total": total_i, "unread": unread_i}
                total += total_i
                unread_total += unread_i
        return {"total": total, "unread": unread_total, "by_type": by_type}

    def mark_proactive_inbox_read(self, message_ids: List[int]) -> int:
        ids = [int(item) for item in message_ids if isinstance(item, int)]
        if not ids:
            return 0
        with self.session_scope() as session:
            for message_id in ids:
                session.execute(
                    sqlite_insert(ProactiveInboxRead)
                    .values(message_id=message_id)
                    .on_conflict_do_nothing(index_elements=["message_id"])
                )
        return len(ids)

    def mark_all_proactive_inbox_read(self, message_types: List[str]) -> int:
        if not message_types:
            return 0
        with self.session_scope() as session:
            read_ids = select(ProactiveInboxRead.message_id)
            rows = session.execute(
                select(ProactiveMessage.id).where(
                    and_(
                        ProactiveMessage.message_type.in_(message_types),
                        ~ProactiveMessage.id.in_(read_ids),
                    )
                )
            ).scalars().all()
            for message_id in rows:
                session.execute(
                    sqlite_insert(ProactiveInboxRead)
                    .values(message_id=int(message_id))
                    .on_conflict_do_nothing(index_elements=["message_id"])
                )
            return len(rows)

    @staticmethod
    def _scheduled_task_to_dict(task: ScheduledTask) -> Dict[str, Any]:
        try:
            payload = json.loads(task.payload or "{}")
        except (TypeError, ValueError):
            payload = {}
        try:
            weekdays = json.loads(task.weekdays or "[]")
        except (TypeError, ValueError):
            weekdays = []
        return {
            "id": int(task.id),
            "name": task.name,
            "task_type": task.task_type,
            "payload": payload if isinstance(payload, dict) else {},
            "weekdays": [int(day) for day in weekdays if isinstance(day, int) or str(day).isdigit()],
            "time_of_day": task.time_of_day,
            "schedule_mode": task.schedule_mode or "fixed",
            "interval_minutes": int(task.interval_minutes) if task.interval_minutes else None,
            "next_run_at": task.next_run_at.isoformat() if task.next_run_at else None,
            "enabled": bool(task.enabled),
            "trading_day_only": bool(task.trading_day_only),
            "created_at": task.created_at.isoformat() if task.created_at else None,
            "updated_at": task.updated_at.isoformat() if task.updated_at else None,
            "last_run_at": task.last_run_at.isoformat() if task.last_run_at else None,
            "last_status": task.last_status,
            "last_message": task.last_message,
        }

    def create_scheduled_task(
        self,
        *,
        name: str,
        task_type: str,
        payload: Dict[str, Any],
        weekdays: List[int],
        time_of_day: str,
        enabled: bool = True,
        trading_day_only: bool = True,
        schedule_mode: str = "fixed",
        interval_minutes: Optional[int] = None,
        next_run_at: Optional[datetime] = None,
    ) -> Dict[str, Any]:
        with self.session_scope() as session:
            task = ScheduledTask(
                name=str(name)[:120],
                task_type=str(task_type),
                payload=json.dumps(payload or {}, ensure_ascii=False),
                weekdays=json.dumps(sorted({int(day) for day in weekdays})),
                time_of_day=str(time_of_day),
                schedule_mode=str(schedule_mode or "fixed"),
                interval_minutes=int(interval_minutes) if interval_minutes is not None else None,
                next_run_at=next_run_at,
                enabled=bool(enabled),
                trading_day_only=bool(trading_day_only),
            )
            session.add(task)
            session.flush()
            return self._scheduled_task_to_dict(task)

    def update_scheduled_task(self, task_id: int, fields: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        allowed = {
            "name",
            "task_type",
            "payload",
            "weekdays",
            "time_of_day",
            "schedule_mode",
            "interval_minutes",
            "next_run_at",
            "enabled",
            "trading_day_only",
        }
        with self.session_scope() as session:
            task = session.get(ScheduledTask, int(task_id))
            if task is None:
                return None
            for key, value in fields.items():
                if key not in allowed:
                    continue
                if key == "payload":
                    task.payload = json.dumps(value or {}, ensure_ascii=False)
                elif key == "weekdays":
                    task.weekdays = json.dumps(sorted({int(day) for day in value}))
                elif key == "enabled":
                    task.enabled = bool(value)
                elif key == "trading_day_only":
                    task.trading_day_only = bool(value)
                elif key == "interval_minutes":
                    task.interval_minutes = int(value) if value is not None else None
                else:
                    setattr(task, key, value)
            session.flush()
            return self._scheduled_task_to_dict(task)

    def delete_scheduled_task(self, task_id: int) -> bool:
        with self.session_scope() as session:
            task = session.get(ScheduledTask, int(task_id))
            if task is None:
                return False
            session.execute(delete(ScheduledTaskRun).where(ScheduledTaskRun.task_id == int(task_id)))
            session.execute(
                delete(MonitorPlanStateRecord).where(MonitorPlanStateRecord.task_id == int(task_id))
            )
            session.delete(task)
            return True

    def get_monitor_plan_state(
        self,
        task_id: int,
        condition_key: str,
        target: str,
    ) -> Optional[Dict[str, Any]]:
        with self.session_scope() as session:
            row = session.execute(
                select(MonitorPlanStateRecord).where(
                    MonitorPlanStateRecord.task_id == int(task_id),
                    MonitorPlanStateRecord.condition_key == str(condition_key),
                    MonitorPlanStateRecord.target == str(target),
                ).limit(1)
            ).scalar_one_or_none()
            if row is None:
                return None
            return {
                "id": int(row.id),
                "task_id": int(row.task_id),
                "condition_key": row.condition_key,
                "target": row.target,
                "last_triggered_at": row.last_triggered_at.isoformat() if row.last_triggered_at else None,
                "cooldown_until": row.cooldown_until.isoformat() if row.cooldown_until else None,
                "last_status": row.last_status,
            }

    def upsert_monitor_plan_state(
        self,
        *,
        task_id: int,
        condition_key: str,
        target: str,
        last_triggered_at: Optional[datetime] = None,
        cooldown_until: Optional[datetime] = None,
        last_status: Optional[str] = None,
    ) -> Dict[str, Any]:
        def _write(session: Session) -> Dict[str, Any]:
            row = session.execute(
                select(MonitorPlanStateRecord).where(
                    MonitorPlanStateRecord.task_id == int(task_id),
                    MonitorPlanStateRecord.condition_key == str(condition_key),
                    MonitorPlanStateRecord.target == str(target),
                ).limit(1)
            ).scalar_one_or_none()
            if row is None:
                row = MonitorPlanStateRecord(
                    task_id=int(task_id),
                    condition_key=str(condition_key),
                    target=str(target),
                )
                session.add(row)
            if last_triggered_at is not None:
                row.last_triggered_at = last_triggered_at
            if cooldown_until is not None:
                row.cooldown_until = cooldown_until
            if last_status is not None:
                row.last_status = str(last_status)
            session.flush()
            return {
                "id": int(row.id),
                "task_id": int(row.task_id),
                "condition_key": row.condition_key,
                "target": row.target,
                "last_triggered_at": row.last_triggered_at.isoformat() if row.last_triggered_at else None,
                "cooldown_until": row.cooldown_until.isoformat() if row.cooldown_until else None,
                "last_status": row.last_status,
            }

        return self._run_write_transaction(
            f"upsert_monitor_plan_state[{task_id}:{condition_key}:{target}]",
            _write,
        )

    def delete_monitor_plan_states(self, task_id: int) -> int:
        with self.session_scope() as session:
            result = session.execute(
                delete(MonitorPlanStateRecord).where(MonitorPlanStateRecord.task_id == int(task_id))
            )
            return int(result.rowcount or 0)

    def prune_monitor_plan_states(
        self,
        task_id: int,
        *,
        known_condition_keys: Iterable[str],
        valid_pairs: Iterable[Tuple[str, str]],
    ) -> int:
        """Remove cooldown rows for targets no longer present in known scopes."""
        known_keys = {str(key) for key in known_condition_keys if key}
        valid = {(str(key), str(target)) for key, target in valid_pairs if key and target}
        if not known_keys:
            return 0
        with self.session_scope() as session:
            rows = session.execute(
                select(MonitorPlanStateRecord).where(
                    MonitorPlanStateRecord.task_id == int(task_id),
                )
            ).scalars().all()
            removed = 0
            for row in rows:
                if row.condition_key in known_keys and (row.condition_key, row.target) not in valid:
                    session.delete(row)
                    removed += 1
            return removed

    def claim_monitor_plan_state(
        self,
        *,
        task_id: int,
        condition_key: str,
        target: str,
        now: datetime,
        cooldown_until: datetime,
    ) -> bool:
        """Atomically claim cooldown for one condition/target before delivery.

        Returns ``True`` only for the run that acquires the cooldown slot.
        SQLite uses ``BEGIN IMMEDIATE`` through ``_run_write_transaction`` so
        two overlapping runs cannot both pass the cooldown check.
        """
        def _claim(session: Session) -> bool:
            row = session.execute(
                select(MonitorPlanStateRecord).where(
                    MonitorPlanStateRecord.task_id == int(task_id),
                    MonitorPlanStateRecord.condition_key == str(condition_key),
                    MonitorPlanStateRecord.target == str(target),
                ).limit(1)
            ).scalar_one_or_none()
            if row is not None and row.cooldown_until is not None and row.cooldown_until > now:
                return False
            if row is None:
                row = MonitorPlanStateRecord(
                    task_id=int(task_id),
                    condition_key=str(condition_key),
                    target=str(target),
                )
                session.add(row)
            row.cooldown_until = cooldown_until
            row.last_status = "claimed"
            session.flush()
            return True

        return self._run_write_transaction(
            f"claim_monitor_plan_state[{task_id}:{condition_key}:{target}]",
            _claim,
        )

    def release_monitor_plan_claim(
        self,
        *,
        task_id: int,
        condition_key: str,
        target: str,
    ) -> None:
        """Release a claim when delivery failed so the next run can retry."""
        def _release(session: Session) -> None:
            row = session.execute(
                select(MonitorPlanStateRecord).where(
                    MonitorPlanStateRecord.task_id == int(task_id),
                    MonitorPlanStateRecord.condition_key == str(condition_key),
                    MonitorPlanStateRecord.target == str(target),
                ).limit(1)
            ).scalar_one_or_none()
            if row is not None and row.last_status == "claimed":
                row.cooldown_until = None
                row.last_status = "delivery_failed"
                session.flush()

        self._run_write_transaction(
            f"release_monitor_plan_claim[{task_id}:{condition_key}:{target}]",
            _release,
        )

    def list_scheduled_tasks(self, *, enabled_only: bool = False) -> List[Dict[str, Any]]:
        with self.session_scope() as session:
            stmt = select(ScheduledTask).order_by(ScheduledTask.time_of_day, ScheduledTask.id)
            if enabled_only:
                stmt = stmt.where(ScheduledTask.enabled.is_(True))
            rows = session.execute(stmt).scalars().all()
            return [self._scheduled_task_to_dict(row) for row in rows]

    def get_scheduled_task(self, task_id: int) -> Optional[Dict[str, Any]]:
        with self.session_scope() as session:
            task = session.get(ScheduledTask, int(task_id))
            return self._scheduled_task_to_dict(task) if task is not None else None

    def save_scheduled_task_run(
        self,
        *,
        task_id: int,
        trigger_source: str,
        status: str,
        message: Optional[str] = None,
        scheduled_for: Optional[datetime] = None,
        slot_key: Optional[str] = None,
        task_queue_id: Optional[str] = None,
        summary: Optional[Dict[str, Any]] = None,
    ) -> Optional[int]:
        """Insert a run receipt; duplicate schedule slots return ``None``."""
        with self.session_scope() as session:
            if slot_key:
                exists = session.execute(
                    select(ScheduledTaskRun.id).where(ScheduledTaskRun.slot_key == slot_key)
                ).scalar_one_or_none()
                if exists is not None:
                    return None
            run = ScheduledTaskRun(
                task_id=int(task_id),
                slot_key=slot_key,
                trigger_source=str(trigger_source),
                status=str(status),
                message=message,
                scheduled_for=scheduled_for,
                task_queue_id=str(task_queue_id) if task_queue_id else None,
                summary_json=json.dumps(summary or {}, ensure_ascii=False) if summary else None,
            )
            session.add(run)
            try:
                session.flush()
            except IntegrityError:
                session.rollback()
                return None
            return int(run.id)

    def claim_scheduled_task_run(
        self,
        *,
        task_id: int,
        trigger_source: str,
        status: str = "running",
        message: Optional[str] = None,
        scheduled_for: Optional[datetime] = None,
        slot_key: Optional[str] = None,
        task_queue_id: Optional[str] = None,
        summary: Optional[Dict[str, Any]] = None,
        active_stale_before: Optional[datetime] = None,
    ) -> Tuple[Optional[int], str]:
        """Atomically insert a run unless its slot or an active run exists.

        Returns ``(run_id, "created")``, ``(None, "duplicate_slot")`` or
        ``(None, "already_running")``. Stale active runs older than
        ``active_stale_before`` are marked failed before allowing a new run.
        """
        def _write(session: Session) -> Tuple[Optional[int], str]:
            if slot_key:
                exists = session.execute(
                    select(ScheduledTaskRun.id).where(ScheduledTaskRun.slot_key == slot_key)
                ).scalar_one_or_none()
                if exists is not None:
                    return None, "duplicate_slot"
            if active_stale_before is not None:
                active_rows = session.execute(
                    select(ScheduledTaskRun).where(
                        ScheduledTaskRun.task_id == int(task_id),
                        ScheduledTaskRun.status.in_(("running", "submitted")),
                    )
                ).scalars().all()
                for row in active_rows:
                    if row.created_at is not None and row.created_at < active_stale_before:
                        row.status = "failed"
                        row.message = "执行超时，自动标记为失败"
                        row.finished_at = datetime.now()
                    else:
                        return None, "already_running"
            run = ScheduledTaskRun(
                task_id=int(task_id),
                slot_key=slot_key,
                trigger_source=str(trigger_source),
                status=str(status),
                message=message,
                scheduled_for=scheduled_for,
                task_queue_id=str(task_queue_id) if task_queue_id else None,
                summary_json=json.dumps(summary or {}, ensure_ascii=False) if summary else None,
            )
            session.add(run)
            try:
                session.flush()
            except IntegrityError:
                session.rollback()
                return None, "duplicate_slot"
            return int(run.id), "created"

        return self._run_write_transaction(
            f"claim_scheduled_task_run[{task_id}]",
            _write,
        )

    def set_scheduled_task_run_queue(
        self,
        run_id: int,
        *,
        task_queue_id: Optional[str] = None,
        status: Optional[str] = None,
        message: Optional[str] = None,
        summary: Optional[Dict[str, Any]] = None,
    ) -> None:
        with self.session_scope() as session:
            run = session.get(ScheduledTaskRun, int(run_id))
            if run is None:
                return
            if task_queue_id is not None:
                run.task_queue_id = str(task_queue_id)
            if status is not None:
                run.status = str(status)
            if message is not None:
                run.message = message
            if summary is not None:
                run.summary_json = json.dumps(summary, ensure_ascii=False)
            session.flush()

    def finish_scheduled_task_run(
        self,
        run_id: int,
        *,
        status: str,
        message: Optional[str] = None,
        summary: Optional[Dict[str, Any]] = None,
    ) -> None:
        with self.session_scope() as session:
            run = session.get(ScheduledTaskRun, int(run_id))
            if run is None:
                return
            run.status = str(status)
            if message is not None:
                run.message = message
            if summary is not None:
                merged: Dict[str, Any] = {}
                if run.summary_json:
                    try:
                        parsed = json.loads(run.summary_json)
                        if isinstance(parsed, dict):
                            merged.update(parsed)
                    except (TypeError, ValueError):
                        pass
                merged.update(summary)
                run.summary_json = json.dumps(merged, ensure_ascii=False)
            run.finished_at = datetime.now()

    def set_scheduled_task_next_run(
        self,
        task_id: int,
        next_run_at: Optional[datetime],
    ) -> None:
        with self.session_scope() as session:
            task = session.get(ScheduledTask, int(task_id))
            if task is None:
                return
            task.next_run_at = next_run_at

    def update_scheduled_task_state(
        self,
        task_id: int,
        *,
        status: str,
        message: Optional[str] = None,
        ran_at: Optional[datetime] = None,
    ) -> None:
        with self.session_scope() as session:
            task = session.get(ScheduledTask, int(task_id))
            if task is None:
                return
            task.last_run_at = ran_at or datetime.now()
            task.last_status = str(status)
            task.last_message = message

    def list_scheduled_task_runs(
        self,
        *,
        task_id: Optional[int] = None,
        since: Optional[datetime] = None,
        until: Optional[datetime] = None,
        limit: int = 200,
    ) -> List[Dict[str, Any]]:
        with self.session_scope() as session:
            stmt = select(ScheduledTaskRun).order_by(desc(ScheduledTaskRun.created_at))
            if task_id is not None:
                stmt = stmt.where(ScheduledTaskRun.task_id == int(task_id))
            if since is not None:
                stmt = stmt.where(ScheduledTaskRun.scheduled_for >= since)
            if until is not None:
                stmt = stmt.where(ScheduledTaskRun.scheduled_for < until)
            stmt = stmt.limit(max(1, min(int(limit), 1000)))
            rows = session.execute(stmt).scalars().all()
            items: List[Dict[str, Any]] = []
            for run in rows:
                summary: Dict[str, Any] = {}
                if run.summary_json:
                    try:
                        parsed = json.loads(run.summary_json)
                        if isinstance(parsed, dict):
                            summary = parsed
                    except (TypeError, ValueError):
                        summary = {}
                items.append({
                    "id": int(run.id),
                    "task_id": int(run.task_id),
                    "trigger_source": run.trigger_source,
                    "status": run.status,
                    "message": run.message,
                    "scheduled_for": run.scheduled_for.isoformat() if run.scheduled_for else None,
                    "created_at": run.created_at.isoformat() if run.created_at else None,
                    "finished_at": run.finished_at.isoformat() if run.finished_at else None,
                    "task_queue_id": run.task_queue_id,
                    "summary": summary,
                })
            return items

    def count_event_agent_runs_for_date(self, brief_date: str) -> int:
        """Return how many event analyses ran on a YYYY-MM-DD date."""
        try:
            start = datetime.strptime(brief_date, "%Y-%m-%d")
        except (TypeError, ValueError):
            return 0
        end = start + timedelta(days=1)
        with self.session_scope() as session:
            stmt = select(func.count(EventAgentRun.id)).where(
                and_(
                    EventAgentRun.created_at >= start,
                    EventAgentRun.created_at < end,
                )
            )
            return int(session.execute(stmt).scalar() or 0)

    def prune_proactive_records(self, cutoff: datetime) -> Dict[str, int]:
        """Delete proactive run records and read markers older than ``cutoff``."""
        with self.session_scope() as session:
            reads = session.execute(
                delete(ProactiveInboxRead).where(ProactiveInboxRead.read_at < cutoff)
            ).rowcount
            briefs = session.execute(
                delete(ProactiveBriefRun).where(ProactiveBriefRun.created_at < cutoff)
            ).rowcount
            events = session.execute(
                delete(EventAgentRun).where(EventAgentRun.created_at < cutoff)
            ).rowcount
            return {
                "inbox_reads": int(reads or 0),
                "brief_runs": int(briefs or 0),
                "event_runs": int(events or 0),
            }

    def get_proactive_type_last_activity(self) -> Dict[str, str]:
        """Return the latest proactive message time for each message type."""
        with self.session_scope() as session:
            rows = session.execute(
                select(
                    ProactiveMessage.message_type,
                    func.max(ProactiveMessage.created_at),
                )
                .group_by(ProactiveMessage.message_type)
            ).all()
            return {
                str(message_type): latest.isoformat() if latest else ""
                for message_type, latest in rows
            }

    def unmark_proactive_inbox_read(self, message_ids: List[int]) -> int:
        ids = [int(item) for item in message_ids if isinstance(item, int)]
        if not ids:
            return 0
        with self.session_scope() as session:
            result = session.execute(
                delete(ProactiveInboxRead).where(ProactiveInboxRead.message_id.in_(ids))
            )
            return int(result.rowcount or 0)

    def get_chat_sessions(
        self,
        limit: int = 50,
        session_prefix: Optional[str] = None,
        extra_session_ids: Optional[List[str]] = None,
        query: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        """
        获取聊天会话列表（从 conversation_messages 聚合）

        Args:
            limit: Maximum number of sessions to return.
            session_prefix: If provided, only return sessions whose session_id
                starts with this prefix.  Used for per-user isolation (e.g.
                ``"telegram_12345"``).
            extra_session_ids: Optional exact session ids to include in
                addition to the scoped prefix.
            query: Optional case-insensitive substring matched against the
                final title, session_id, or any message content.

        Returns:
            置顶会话优先、其内按最近活跃时间倒序的会话列表，每条包含
            session_id, title, message_count, created_at, last_active,
            pinned, custom_title，以及查询命中时的 match_message_id /
            match_role / match_snippet。
        """
        from sqlalchemy import case, func

        with self.session_scope() as session:
            normalized_prefix = None
            if session_prefix:
                normalized_prefix = session_prefix if session_prefix.endswith(":") else f"{session_prefix}:"
            exact_ids = [sid for sid in (extra_session_ids or []) if sid]

            # 聚合每个 session 的消息数和最后活跃时间；排序 / 置顶 / limit 全部在
            # SQL 完成，避免会话数超过 SQLite 绑定变量上限时再把全部 id 塞进 IN。
            stats = select(
                ConversationMessage.session_id.label("session_id"),
                func.count(ConversationMessage.id).label("message_count"),
                func.min(ConversationMessage.created_at).label("created_at"),
                func.max(ConversationMessage.created_at).label("last_active"),
            )
            conditions = []
            if normalized_prefix:
                conditions.append(ConversationMessage.session_id.startswith(normalized_prefix))
            if exact_ids:
                conditions.append(ConversationMessage.session_id.in_(exact_ids))
            stats = stats.where(
                and_(
                    ~ConversationMessage.session_id.startswith("proactive:"),
                    ~ConversationMessage.session_id.startswith("scheduled:"),
                )
            )
            if conditions:
                stats = stats.where(or_(*conditions))
            stats = stats.group_by(ConversationMessage.session_id).subquery()

            ranked_titles = (
                select(
                    ConversationMessage.session_id.label("session_id"),
                    ConversationMessage.content.label("content"),
                    func.row_number()
                    .over(
                        partition_by=ConversationMessage.session_id,
                        order_by=(
                            ConversationMessage.created_at.asc(),
                            ConversationMessage.id.asc(),
                        ),
                    )
                    .label("rn"),
                )
                .where(ConversationMessage.role == "user")
                .subquery()
            )
            first_user = (
                select(
                    ranked_titles.c.session_id.label("session_id"),
                    ranked_titles.c.content.label("first_user_content"),
                )
                .where(ranked_titles.c.rn == 1)
                .subquery()
            )

            normalized_query = (query or "").strip()
            pattern = ""
            matching_messages = None
            if normalized_query:
                escaped = (
                    normalized_query.lower()
                    .replace("\\", "\\\\")
                    .replace("%", "\\%")
                    .replace("_", "\\_")
                )
                pattern = f"%{escaped}%"
                match_conditions = [
                    ~ConversationMessage.session_id.startswith("proactive:"),
                    ~ConversationMessage.session_id.startswith("scheduled:"),
                    func.lower(ConversationMessage.content).like(pattern, escape="\\"),
                ]
                if conditions:
                    match_conditions.append(or_(*conditions))
                ranked_matches = (
                    select(
                        ConversationMessage.session_id.label("session_id"),
                        ConversationMessage.id.label("match_message_id"),
                        ConversationMessage.role.label("match_role"),
                        ConversationMessage.content.label("match_content"),
                        func.row_number()
                        .over(
                            partition_by=ConversationMessage.session_id,
                            order_by=ConversationMessage.id.desc(),
                        )
                        .label("rn"),
                    )
                    .where(and_(*match_conditions))
                    .subquery()
                )
                matching_messages = (
                    select(
                        ranked_matches.c.session_id.label("session_id"),
                        ranked_matches.c.match_message_id,
                        ranked_matches.c.match_role,
                        ranked_matches.c.match_content,
                    )
                    .where(ranked_matches.c.rn == 1)
                    .subquery()
                )

            pinned_order = case(
                (ConversationSessionMeta.pinned.is_(True), 0),
                else_=1,
            )
            select_columns = [
                stats.c.session_id,
                stats.c.message_count,
                stats.c.created_at,
                stats.c.last_active,
                ConversationSessionMeta.custom_title.label("custom_title"),
                func.coalesce(ConversationSessionMeta.pinned, False).label("pinned"),
                first_user.c.first_user_content.label("first_user_content"),
            ]
            if matching_messages is not None:
                select_columns.extend([
                    matching_messages.c.match_message_id,
                    matching_messages.c.match_role,
                    matching_messages.c.match_content,
                ])
            stmt = (
                select(*select_columns)
                .select_from(stats)
                .outerjoin(
                    ConversationSessionMeta,
                    ConversationSessionMeta.session_id == stats.c.session_id,
                )
                .outerjoin(
                    first_user,
                    first_user.c.session_id == stats.c.session_id,
                )
            )
            if matching_messages is not None:
                stmt = stmt.outerjoin(
                    matching_messages,
                    matching_messages.c.session_id == stats.c.session_id,
                )
            stmt = stmt.order_by(pinned_order, stats.c.last_active.desc())

            if normalized_query:
                stmt = stmt.where(
                    or_(
                        func.lower(stats.c.session_id).like(pattern, escape="\\"),
                        func.lower(
                            func.coalesce(ConversationSessionMeta.custom_title, "")
                        ).like(pattern, escape="\\"),
                        func.lower(
                            func.coalesce(first_user.c.first_user_content, "")
                        ).like(pattern, escape="\\"),
                        matching_messages.c.match_message_id.is_not(None),
                    )
                )
            if limit is not None:
                stmt = stmt.limit(max(0, int(limit)))

            rows = session.execute(stmt).all()
            results: List[Dict[str, Any]] = []
            for row in rows:
                sid = row.session_id
                raw_custom_title = row.custom_title
                custom_title = (
                    raw_custom_title.strip() if isinstance(raw_custom_title, str) else None
                ) or None
                derived_title = DatabaseManager._session_title_from_message(
                    row.first_user_content
                )
                title = custom_title or derived_title
                match_message_id: Optional[int] = None
                match_role: Optional[str] = None
                match_snippet: Optional[str] = None
                if matching_messages is not None and row.match_message_id is not None:
                    match_message_id = int(row.match_message_id)
                    match_role = str(row.match_role or "") or None
                    match_snippet = DatabaseManager._format_search_snippet(
                        row.match_content,
                        normalized_query,
                    )
                results.append({
                    "session_id": sid,
                    "title": title,
                    "message_count": row.message_count,
                    "created_at": row.created_at.isoformat() if row.created_at else None,
                    "last_active": row.last_active.isoformat() if row.last_active else None,
                    "pinned": bool(row.pinned),
                    "custom_title": custom_title,
                    "match_snippet": match_snippet,
                    "match_message_id": match_message_id,
                    "match_role": match_role,
                })
            return results

    def get_conversation_messages(
        self,
        session_id: str,
        limit: int = 100,
        anchor_message_id: Optional[int] = None,
    ) -> List[Dict[str, Any]]:
        """
        获取单个会话最近的 limit 条消息（按时间正序返回，用于前端恢复历史）

        早先按 `created_at` 正序 + limit 取的是**最早**的 100 条：长会话刷新后
        最近几轮会消失。这里改为倒序取最新 N 条再反转，未命中索引的排序由
        `id` 兜底（同一秒的多条消息不能靠时间区分）。

        传入 `anchor_message_id` 时返回以该消息为中心的窗口，用于从搜索结果
        跳转到超出最近 100 条的早期消息；锚点不存在时回退到最新消息。
        """
        max_messages = max(0, int(limit))
        if max_messages == 0:
            return []
        with self.session_scope() as session:
            messages = []
            anchor_id: Optional[int] = None
            if anchor_message_id is not None:
                try:
                    anchor_id = int(anchor_message_id)
                except (TypeError, ValueError):
                    anchor_id = None
            anchor = None
            if anchor_id is not None:
                anchor = session.execute(
                    select(ConversationMessage).where(
                        ConversationMessage.session_id == session_id,
                        ConversationMessage.id == anchor_id,
                    )
                ).scalar_one_or_none()
            if anchor is not None:
                left_limit = max(1, (max_messages + 1) // 2)
                right_limit = max(0, max_messages - left_limit)
                left = list(
                    session.execute(
                        select(ConversationMessage)
                        .where(
                            ConversationMessage.session_id == session_id,
                            ConversationMessage.id <= anchor.id,
                        )
                        .order_by(
                            ConversationMessage.created_at.desc(),
                            ConversationMessage.id.desc(),
                        )
                        .limit(left_limit)
                    ).scalars().all()
                )[::-1]
                right = list(
                    session.execute(
                        select(ConversationMessage)
                        .where(
                            ConversationMessage.session_id == session_id,
                            ConversationMessage.id > anchor.id,
                        )
                        .order_by(
                            ConversationMessage.created_at.asc(),
                            ConversationMessage.id.asc(),
                        )
                        .limit(right_limit)
                    ).scalars().all()
                )
                messages = left + right
                remaining = max_messages - len(messages)
                if remaining > 0 and left:
                    earlier = list(
                        session.execute(
                            select(ConversationMessage)
                            .where(
                                ConversationMessage.session_id == session_id,
                                ConversationMessage.id < left[0].id,
                            )
                            .order_by(
                                ConversationMessage.created_at.desc(),
                                ConversationMessage.id.desc(),
                            )
                            .limit(remaining)
                        ).scalars().all()
                    )[::-1]
                    messages = earlier + messages
            if not messages:
                stmt = (
                    select(ConversationMessage)
                    .where(ConversationMessage.session_id == session_id)
                    .order_by(
                        ConversationMessage.created_at.desc(),
                        ConversationMessage.id.desc(),
                    )
                    .limit(max_messages)
                )
                messages = list(session.execute(stmt).scalars().all())[::-1]
            metadata_by_id: Dict[int, Dict[str, Any]] = {}
            message_ids = [int(msg.id) for msg in messages]
            feedback_by_id: Dict[int, Dict[str, Any]] = {}
            if message_ids:
                feedback_rows = session.execute(
                    select(AgentMessageFeedback).where(
                        AgentMessageFeedback.session_id == session_id,
                        AgentMessageFeedback.message_id.in_(message_ids),
                    )
                ).scalars().all()
                for row in feedback_rows:
                    feedback_by_id[int(row.message_id)] = self._agent_feedback_to_dict(row)
                metadata_rows = session.execute(
                    select(ConversationMessageMetadata).where(
                        ConversationMessageMetadata.session_id == session_id,
                        ConversationMessageMetadata.message_id.in_(message_ids),
                    )
                ).scalars().all()
                for row in metadata_rows:
                    try:
                        parsed = json.loads(row.metadata_json)
                    except (TypeError, ValueError) as exc:
                        logger.warning(
                            "Ignoring invalid conversation message metadata for message %s: %s",
                            row.message_id,
                            exc,
                        )
                        continue
                    if isinstance(parsed, dict):
                        metadata_by_id[int(row.message_id)] = parsed

            results: List[Dict[str, Any]] = []
            for msg in messages:
                item = {
                    "id": str(msg.id),
                    "role": msg.role,
                    "content": msg.content,
                    "created_at": msg.created_at.isoformat() if msg.created_at else None,
                }
                metadata = metadata_by_id.get(int(msg.id))
                if metadata is not None:
                    item["metadata"] = metadata
                feedback = feedback_by_id.get(int(msg.id))
                if feedback is not None:
                    item["feedback"] = feedback
                results.append(item)
            return results

    def delete_conversation_messages_from(
        self,
        session_id: str,
        user_message_id: int,
    ) -> List[int]:
        """Delete a user message and every later message in the session.

        Used by edit-and-resend: the edited user turn and everything after it
        are replaced by the new turn. Returns deleted message ids in ascending
        order, or an empty list when the target does not exist in this session
        or is not a user message.
        """
        try:
            target_id = int(user_message_id)
        except (TypeError, ValueError):
            return []
        with self.session_scope() as session:
            target = session.execute(
                select(ConversationMessage).where(
                    ConversationMessage.session_id == session_id,
                    ConversationMessage.id == target_id,
                    ConversationMessage.role == "user",
                )
            ).scalar_one_or_none()
            if target is None:
                return []
            ids = [
                int(message_id)
                for message_id in session.execute(
                    select(ConversationMessage.id)
                    .where(
                        ConversationMessage.session_id == session_id,
                        ConversationMessage.id >= target.id,
                    )
                    .order_by(ConversationMessage.id.asc())
                ).scalars().all()
            ]
            session.execute(
                delete(ConversationMessageMetadata).where(
                    ConversationMessageMetadata.session_id == session_id,
                    ConversationMessageMetadata.message_id >= target.id,
                )
            )
            session.execute(
                delete(AgentMessageFeedback).where(
                    AgentMessageFeedback.session_id == session_id,
                    AgentMessageFeedback.message_id >= target.id,
                )
            )
            session.execute(
                delete(AgentProviderTurn).where(
                    AgentProviderTurn.session_id == session_id,
                    or_(
                        AgentProviderTurn.anchor_user_message_id >= target.id,
                        AgentProviderTurn.anchor_assistant_message_id >= target.id,
                    ),
                )
            )
            session.execute(
                delete(ConversationSummary).where(
                    ConversationSummary.session_id == session_id,
                    ConversationSummary.covered_message_id >= target.id,
                )
            )
            session.execute(
                delete(ConversationMessage).where(
                    ConversationMessage.session_id == session_id,
                    ConversationMessage.id >= target.id,
                )
            )
            return ids

    def delete_conversation_turn(
        self,
        session_id: str,
        assistant_message_id: int,
    ) -> List[int]:
        """Delete an assistant reply and its preceding user turn for regeneration/retry.

        Returns the deleted message ids in ascending order, or an empty list
        when the target does not exist in this session or is not an assistant
        message.
        """
        try:
            target_id = int(assistant_message_id)
        except (TypeError, ValueError):
            return []
        with self.session_scope() as session:
            assistant = session.execute(
                select(ConversationMessage).where(
                    ConversationMessage.session_id == session_id,
                    ConversationMessage.id == target_id,
                    ConversationMessage.role == "assistant",
                )
            ).scalar_one_or_none()
            if assistant is None:
                return []
            user_message = session.execute(
                select(ConversationMessage)
                .where(
                    ConversationMessage.session_id == session_id,
                    ConversationMessage.role == "user",
                    ConversationMessage.id < assistant.id,
                )
                .order_by(ConversationMessage.id.desc())
                .limit(1)
            ).scalar_one_or_none()

            ids = [int(assistant.id)]
            if user_message is not None:
                ids.insert(0, int(user_message.id))
            min_id = min(ids)

            session.execute(
                delete(ConversationMessageMetadata).where(
                    ConversationMessageMetadata.session_id == session_id,
                    ConversationMessageMetadata.message_id.in_(ids),
                )
            )
            session.execute(
                delete(AgentMessageFeedback).where(
                    AgentMessageFeedback.session_id == session_id,
                    AgentMessageFeedback.message_id.in_(ids),
                )
            )
            provider_conditions = [
                AgentProviderTurn.anchor_assistant_message_id == assistant.id
            ]
            if user_message is not None:
                provider_conditions.append(
                    AgentProviderTurn.anchor_user_message_id == user_message.id
                )
            session.execute(
                delete(AgentProviderTurn).where(
                    AgentProviderTurn.session_id == session_id,
                    or_(*provider_conditions),
                )
            )
            session.execute(
                delete(ConversationSummary).where(
                    ConversationSummary.session_id == session_id,
                    ConversationSummary.covered_message_id >= min_id,
                )
            )
            session.execute(
                delete(ConversationMessage).where(
                    ConversationMessage.session_id == session_id,
                    ConversationMessage.id.in_(ids),
                )
            )
            return ids

    def delete_conversation_session(self, session_id: str) -> int:
        """
        删除指定会话的所有消息

        Returns:
            删除的消息数
        """
        with self.session_scope() as session:
            session.execute(
                delete(ConversationMessageMetadata).where(
                    ConversationMessageMetadata.session_id == session_id
                )
            )
            session.execute(
                delete(AgentMessageFeedback).where(
                    AgentMessageFeedback.session_id == session_id
                )
            )
            session.execute(
                delete(ConversationSessionMeta).where(
                    ConversationSessionMeta.session_id == session_id
                )
            )
            session.execute(
                delete(ConversationSessionState).where(
                    ConversationSessionState.session_id == session_id
                )
            )
            session.execute(
                delete(AgentProviderTurn).where(
                    AgentProviderTurn.session_id == session_id
                )
            )
            session.execute(
                delete(ConversationSummary).where(
                    ConversationSummary.session_id == session_id
                )
            )
            result = session.execute(
                delete(ConversationMessage).where(
                    ConversationMessage.session_id == session_id
                )
            )
            return result.rowcount

    # ------------------------------------------------------------------
    # LLM usage tracking
    # ------------------------------------------------------------------

    def record_llm_usage(
        self,
        call_type: str,
        model: str,
        prompt_tokens: int,
        completion_tokens: int,
        total_tokens: int,
        stock_code: Optional[str] = None,
        **telemetry: Any,
    ) -> None:
        """Append one LLM call record to llm_usage."""
        row_values: Dict[str, Any] = {
            "call_type": call_type,
            "model": model or "unknown",
            "stock_code": stock_code,
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": total_tokens,
        }
        for column in _LLM_USAGE_TELEMETRY_COLUMN_SQL:
            row_values[column] = None if column in _LLM_USAGE_DROPPED_FREE_TEXT_COLUMNS else telemetry.get(column)
        row = LLMUsage(**row_values)
        with self.session_scope() as session:
            session.add(row)

    def get_llm_usage_summary(
        self,
        from_dt: datetime,
        to_dt: datetime,
    ) -> Dict[str, Any]:
        """Return aggregated token usage between from_dt and to_dt.

        Returns a dict with keys:
          total_calls, total_prompt_tokens, total_completion_tokens, total_tokens,
          by_call_type: list of {call_type, calls, prompt_tokens,
            completion_tokens, total_tokens},
          by_model: list of {model, calls, prompt_tokens, completion_tokens,
            total_tokens, max_total_tokens}
        """
        with self.session_scope() as session:
            base_filter = and_(
                LLMUsage.called_at >= from_dt,
                LLMUsage.called_at <= to_dt,
            )

            # Overall totals
            totals = session.execute(
                select(
                    func.count(LLMUsage.id).label("calls"),
                    func.coalesce(func.sum(LLMUsage.prompt_tokens), 0).label("prompt_tokens"),
                    func.coalesce(func.sum(LLMUsage.completion_tokens), 0).label("completion_tokens"),
                    func.coalesce(func.sum(LLMUsage.total_tokens), 0).label("tokens"),
                ).where(base_filter)
            ).one()

            # Breakdown by call_type
            by_type_rows = session.execute(
                select(
                    LLMUsage.call_type,
                    func.count(LLMUsage.id).label("calls"),
                    func.coalesce(func.sum(LLMUsage.prompt_tokens), 0).label("prompt_tokens"),
                    func.coalesce(func.sum(LLMUsage.completion_tokens), 0).label("completion_tokens"),
                    func.coalesce(func.sum(LLMUsage.total_tokens), 0).label("tokens"),
                )
                .where(base_filter)
                .group_by(LLMUsage.call_type)
                .order_by(desc(func.sum(LLMUsage.total_tokens)))
            ).all()

            # Breakdown by model
            by_model_rows = session.execute(
                select(
                    LLMUsage.model,
                    func.count(LLMUsage.id).label("calls"),
                    func.coalesce(func.sum(LLMUsage.prompt_tokens), 0).label("prompt_tokens"),
                    func.coalesce(func.sum(LLMUsage.completion_tokens), 0).label("completion_tokens"),
                    func.coalesce(func.sum(LLMUsage.total_tokens), 0).label("tokens"),
                    func.coalesce(func.max(LLMUsage.total_tokens), 0).label("max_total_tokens"),
                )
                .where(base_filter)
                .group_by(LLMUsage.model)
                .order_by(desc(func.sum(LLMUsage.total_tokens)))
            ).all()

        return {
            "total_calls": totals.calls,
            "total_prompt_tokens": totals.prompt_tokens,
            "total_completion_tokens": totals.completion_tokens,
            "total_tokens": totals.tokens,
            "by_call_type": [
                {
                    "call_type": r.call_type,
                    "calls": r.calls,
                    "prompt_tokens": r.prompt_tokens,
                    "completion_tokens": r.completion_tokens,
                    "total_tokens": r.tokens,
                }
                for r in by_type_rows
            ],
            "by_model": [
                {
                    "model": r.model,
                    "calls": r.calls,
                    "prompt_tokens": r.prompt_tokens,
                    "completion_tokens": r.completion_tokens,
                    "total_tokens": r.tokens,
                    "max_total_tokens": r.max_total_tokens,
                }
                for r in by_model_rows
            ],
        }

    def get_llm_usage_records(
        self,
        from_dt: datetime,
        to_dt: datetime,
        limit: int = 50,
    ) -> List[Dict[str, Any]]:
        """Return recent LLM usage audit rows between from_dt and to_dt.

        Each row contains id, call_type, model, stock_code, prompt_tokens,
        completion_tokens, total_tokens, and called_at. Results are ordered by
        newest call first, and limit is clamped to the public API range.
        """
        normalized_limit = max(1, min(int(limit or 50), 200))
        with self.session_scope() as session:
            rows = session.execute(
                select(
                    LLMUsage.id,
                    LLMUsage.call_type,
                    LLMUsage.model,
                    LLMUsage.stock_code,
                    LLMUsage.prompt_tokens,
                    LLMUsage.completion_tokens,
                    LLMUsage.total_tokens,
                    LLMUsage.called_at,
                )
                .where(
                    and_(
                        LLMUsage.called_at >= from_dt,
                        LLMUsage.called_at <= to_dt,
                    )
                )
                .order_by(desc(LLMUsage.called_at), desc(LLMUsage.id))
                .limit(normalized_limit)
            ).all()

        return [
            {
                "id": r.id,
                "call_type": r.call_type,
                "model": r.model,
                "stock_code": r.stock_code,
                "prompt_tokens": r.prompt_tokens,
                "completion_tokens": r.completion_tokens,
                "total_tokens": r.total_tokens,
                "called_at": r.called_at,
            }
            for r in rows
        ]


# 便捷函数
def get_db() -> DatabaseManager:
    """获取数据库管理器实例的快捷方式"""
    return DatabaseManager.get_instance()


def persist_llm_usage(
    usage: Dict[str, Any],
    model: str,
    call_type: str,
    stock_code: Optional[str] = None,
) -> None:
    """Fire-and-forget: write one LLM call record to llm_usage. Never raises."""
    try:
        if usage is None:
            usage = {}
        prompt_cache_telemetry_disabled = bool(
            getattr(usage, _LLM_PROMPT_CACHE_TELEMETRY_DISABLED_ATTR, False)
        )
        prompt_tokens = _coerce_llm_usage_non_negative_int(usage.get("prompt_tokens")) or 0
        completion_tokens = _coerce_llm_usage_non_negative_int(usage.get("completion_tokens")) or 0
        total_tokens = _coerce_llm_usage_non_negative_int(usage.get("total_tokens")) or 0
        telemetry = {
            column: usage.get(column)
            for column in _LLM_USAGE_TELEMETRY_COLUMN_SQL
        }
        if prompt_cache_telemetry_disabled:
            for column in _LLM_PROMPT_CACHE_TELEMETRY_COLUMNS:
                telemetry[column] = None
        for column in _LLM_USAGE_INTEGER_TELEMETRY_COLUMNS:
            telemetry[column] = _coerce_llm_usage_non_negative_int(telemetry.get(column))
        telemetry["normalized_prompt_tokens"] = (
            telemetry.get("normalized_prompt_tokens")
            if telemetry.get("normalized_prompt_tokens") is not None
            else prompt_tokens
        )
        telemetry["normalized_completion_tokens"] = (
            telemetry.get("normalized_completion_tokens")
            if telemetry.get("normalized_completion_tokens") is not None
            else completion_tokens
        )
        telemetry["normalized_total_tokens"] = (
            telemetry.get("normalized_total_tokens")
            if telemetry.get("normalized_total_tokens") is not None
            else total_tokens
        )
        has_usage_payload = bool(usage.get("provider_usage_json")) or any(
            key in usage
            for key in (
                "prompt_tokens",
                "completion_tokens",
                "total_tokens",
                "normalized_prompt_tokens",
                "normalized_completion_tokens",
                "normalized_total_tokens",
            )
        )
        if not prompt_cache_telemetry_disabled:
            telemetry["cache_capability"] = usage.get("cache_capability") or "unknown"
            telemetry["cache_eligibility"] = usage.get("cache_eligibility") or "unknown"
            telemetry["cache_observation"] = usage.get("cache_observation") or (
                "no_usage" if not has_usage_payload else "unknown"
            )
        db = DatabaseManager.get_instance()
        db.record_llm_usage(
            call_type=call_type,
            model=model,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            total_tokens=total_tokens,
            stock_code=stock_code,
            **telemetry,
        )
    except Exception as exc:
        logging.getLogger(__name__).warning("[LLM usage] failed to persist usage record: %s", exc)


def _coerce_llm_usage_non_negative_int(value: Any) -> Optional[int]:
    if value is None:
        return None
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value >= 0 else None
    if isinstance(value, float):
        if value < 0 or not value.is_integer():
            return None
        return int(value)
    if isinstance(value, str):
        text = value.strip()
        if not text or not text.isdigit():
            return None
        return int(text)
    return None


class PaperAccountRecord(Base):
    """Paper-trading virtual account (tracking AI decision-signal performance)."""

    __tablename__ = 'paper_accounts'

    id = Column(Integer, primary_key=True, autoincrement=True)
    name = Column(String(64), nullable=False, default='模拟盘')
    initial_capital = Column(Float, nullable=False, default=1000000.0)
    cash = Column(Float, nullable=False, default=1000000.0)
    status = Column(String(16), nullable=False, default='active', index=True)
    created_at = Column(DateTime, default=utc_naive_now, index=True)
    updated_at = Column(DateTime, default=utc_naive_now, onupdate=utc_naive_now)


class PaperPositionRecord(Base):
    """Open/closed paper position tracking one stock per account."""

    __tablename__ = 'paper_positions'

    id = Column(Integer, primary_key=True, autoincrement=True)
    account_id = Column(Integer, ForeignKey('paper_accounts.id'), nullable=False, index=True)
    stock_code = Column(String(16), nullable=False, index=True)
    stock_name = Column(String(64))
    market = Column(String(8), index=True)
    quantity = Column(Float, nullable=False, default=0.0)
    avg_cost = Column(Float)
    current_price = Column(Float)
    market_value = Column(Float)
    open_signal_id = Column(Integer, ForeignKey('decision_signals.id'), index=True)
    entry_date = Column(Date)
    stop_loss = Column(Float)
    target_price = Column(Float)
    status = Column(String(16), nullable=False, default='open', index=True)
    # 生命周期内累计的已实现盈亏与卖出成本基数：平仓/减仓时按本仓位的均价累计，
    # 不用按股票代码聚合全部流水（否则同代码重新开仓会改写历史已平仓行的盈亏）。
    # 旧数据为 NULL，由服务层按本行的均价/平仓价回退计算。
    realized_pnl = Column(Float)
    realized_cost_basis = Column(Float)
    created_at = Column(DateTime, default=utc_naive_now, index=True)
    updated_at = Column(DateTime, default=utc_naive_now, onupdate=utc_naive_now)

    __table_args__ = (
        Index('ix_paper_position_account_status', 'account_id', 'status'),
        Index('ix_paper_position_account_stock', 'account_id', 'stock_code'),
    )


class PaperTradeRecord(Base):
    """Executed paper trade (buy/sell fill)."""

    __tablename__ = 'paper_trades'

    id = Column(Integer, primary_key=True, autoincrement=True)
    account_id = Column(Integer, ForeignKey('paper_accounts.id'), nullable=False, index=True)
    signal_id = Column(Integer, ForeignKey('decision_signals.id'), index=True)
    stock_code = Column(String(16), nullable=False, index=True)
    stock_name = Column(String(64))
    side = Column(String(8), nullable=False)  # buy / sell
    quantity = Column(Float, nullable=False)
    price = Column(Float, nullable=False)
    amount = Column(Float, nullable=False)
    # Commission + stamp duty + transfer fee charged on this fill (slippage is
    # already inside `price`). Cash moves by `amount ± fee`, so without it the
    # trade log cannot be reconciled against the account's cash.
    fee = Column(Float, default=0.0)
    trade_date = Column(Date, nullable=False, index=True)
    reason = Column(String(32), default='signal_action')
    created_at = Column(DateTime, default=utc_naive_now, index=True)

    __table_args__ = (
        Index('ix_paper_trade_account_date', 'account_id', 'trade_date'),
    )


class PaperSignalRecord(Base):
    """Consumed decision-signal record (dedup + disposition)."""

    __tablename__ = 'paper_signals'

    id = Column(Integer, primary_key=True, autoincrement=True)
    account_id = Column(Integer, ForeignKey('paper_accounts.id'), nullable=False, index=True)
    signal_id = Column(Integer, ForeignKey('decision_signals.id'), nullable=False, index=True)
    action = Column(String(16), nullable=False)
    disposition = Column(String(16), nullable=False, default='ignored')
    processed_at = Column(DateTime, default=utc_naive_now, index=True)

    __table_args__ = (
        Index('uq_paper_signal_account_signal', 'account_id', 'signal_id', unique=True),
    )


class PaperEquitySnapshotRecord(Base):
    """Daily equity-curve snapshot (idempotent per account+date)."""

    __tablename__ = 'paper_equity_snapshots'

    id = Column(Integer, primary_key=True, autoincrement=True)
    account_id = Column(Integer, ForeignKey('paper_accounts.id'), nullable=False, index=True)
    trade_date = Column(Date, nullable=False, index=True)
    cash = Column(Float, nullable=False, default=0.0)
    market_value = Column(Float, nullable=False, default=0.0)
    net_value = Column(Float, nullable=False, default=0.0)
    return_pct = Column(Float)
    created_at = Column(DateTime, default=utc_naive_now, index=True)

    __table_args__ = (
        Index('uq_paper_equity_account_date', 'account_id', 'trade_date', unique=True),
    )


if __name__ == "__main__":
    # 测试代码
    logging.basicConfig(level=logging.DEBUG)
    
    db = get_db()
    
    print("=== 数据库测试 ===")
    print(f"数据库初始化成功")
    
    # 测试检查今日数据
    has_data = db.has_today_data('600519')
    print(f"茅台今日是否有数据: {has_data}")
    
    # 测试保存数据
    test_df = pd.DataFrame({
        'date': [date.today()],
        'open': [1800.0],
        'high': [1850.0],
        'low': [1780.0],
        'close': [1820.0],
        'volume': [10000000],
        'amount': [18200000000],
        'pct_chg': [1.5],
        'ma5': [1810.0],
        'ma10': [1800.0],
        'ma20': [1790.0],
        'volume_ratio': [1.2],
    })
    
    saved = db.save_daily_data(test_df, '600519', 'TestSource')
    print(f"保存测试数据: {saved} 条")
    
    # 测试获取上下文
    context = db.get_analysis_context('600519')
    print(f"分析上下文: {context}")
