# -*- coding: utf-8 -*-
"""Paper-trading service: drives a virtual account from AI decision signals.

Tracks how well the AI's buy/add/sell/reduce recommendations would have
performed, producing positions, a daily equity curve and trade records.
"""

from __future__ import annotations

import json
import logging
import math
import os
import threading
import time
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import date, datetime, timedelta, timezone
from typing import Any, Dict, Iterator, List, Optional, Tuple

from src.core.trading_calendar import (
    get_effective_trading_date,
    get_market_for_stock,
    get_market_now,
    is_market_open,
    resolve_fill_session,
)
from src.repositories.decision_signal_repo import DecisionSignalRepository
from src.repositories.paper_repo import PaperRepository
from src.services.paper_notify import send_paper_fill_notification
from src.storage import DatabaseManager, DecisionSignalRecord, utc_naive_now

logger = logging.getLogger(__name__)

# Default target weight of total assets allocated per opened position. Overridable
# per service instance (e.g. from the `PAPER_POSITION_WEIGHT` config).
POSITION_WEIGHT = 0.20
# Starting cash for a newly created paper account, unless `PAPER_INITIAL_CAPITAL`
# or an explicit argument overrides it. Only consulted at creation time: an
# existing account keeps the capital it was opened with.
INITIAL_CAPITAL = 1000000.0
# Lookback used when loading price bars for live valuation.
DEFAULT_LOOKBACK_DAYS = 365
# Commission rate applied to every market unless `PAPER_FEE_COMMISSION_RATE`
# overrides it. The broker-negotiable part of the cost, hence configurable.
COMMISSION_RATE = 0.00025
# Adverse slippage per fill, in basis points. Defaults to 0: slippage is an
# assumption about execution quality, not an observable fee, so the simulation
# does not invent it unless the user asks for it.
SLIPPAGE_BPS = 0.0
# A 股最低佣金（元/笔），除非 `PAPER_MIN_COMMISSION` 覆盖。很多券商已免 5 元，而单笔
# 2 万以下时它完全主导手续费率，所以必须可配。港股/美股模板各自为 0，不受此影响。
MIN_COMMISSION = 5.0
# Fixed risk bracket for screening-driven buys. Screening candidates carry a
# reference price but no plan, so the paper account needs an exit rule of its
# own; 5%/10% keeps the simulated trade from becoming a buy-and-forget position.
_SCREENING_STOP_LOSS_PCT = 0.05
_SCREENING_TAKE_PROFIT_PCT = 0.10
# Portfolio-level buying discipline for screening-driven entries. Without these
# caps every screening run/name competes for whatever cash is left: the account
# ends up with fragmented positions and repeatedly re-enters names that just
# stopped out.
MAX_POSITIONS = 5
STOP_LOSS_COOLDOWN_DAYS = 7
SCREENING_MIN_LLM_SCORE = 80.0
# Minimum room between the fill and the declared stop before a buy is rejected.
# A fill already inside 1% of the stop means the session invalidated the plan:
# booking the position would stop it out on the next tick instead of expressing
# the planned 5% risk (after-close signals used to become such entries whenever
# the next session opened 3-5% lower).
_MIN_STOP_DISTANCE_PCT = 0.01

# Statutory / exchange fees per market. These are set by the venue rather than
# negotiated, so they live here instead of in config. `stamp_duty_sell_only`
# captures the A股 rule where 印花税 is charged on the sell side alone, while
# 港股 charges it both ways. Unlisted markets fall back to the A股 profile, which
# is the account's home market — assuming zero statutory cost would understate.
_MARKET_FEE_PROFILE: Dict[str, Dict[str, Any]] = {
    "cn": {
        "min_commission": MIN_COMMISSION,
        "stamp_duty_rate": 0.0005,
        "stamp_duty_sell_only": True,
        "transfer_fee_rate": 0.00001,
    },
    "hk": {
        "min_commission": 0.0,
        "stamp_duty_rate": 0.001,
        "stamp_duty_sell_only": False,
        # 交易费 + 交易征费 + 结算费 + 财务汇报局交易征费 合计约 0.0105%。
        "transfer_fee_rate": 0.000105,
    },
    "us": {
        "min_commission": 0.0,
        "stamp_duty_rate": 0.0,
        "stamp_duty_sell_only": False,
        "transfer_fee_rate": 0.0,
    },
}

# Actions that open or add to a position.
_OPEN_ACTIONS = ("buy", "add")
# Actions that close or reduce a position.
_CLOSE_ACTIONS = ("sell", "reduce")
# Dispositions that actually change the portfolio; only these need a follow-up
# valuation (hold/ignored leave positions untouched, so a daily mark-to-market
# adds nothing and only pollutes the equity curve with redundant snapshots).
_PORTFOLIO_CHANGING_DISPOSITIONS = ("opened", "added", "reduced", "closed")

# Dispositions recorded when a data-source failure prevented pricing; these are
# *not* persisted as consumed so the signal can be retried on a later run rather
# than being permanently dropped (single data-source failures must not silently
# discard a trade that should have filled).
_DATA_UNAVAILABLE = "data_unavailable"

# `data_unavailable` 的成因。三者对用户意味着完全不同的下一步（等下一轮 / 去查数据源 /
# 去改配置），所以随 API 一起返回，而不是只给一个 ``unavailable: N`` 的计数。
_UNAVAILABLE_NO_LOCAL_BAR = "no_local_bar"  # 本地没有当日 bar，且本次未触发补数
_UNAVAILABLE_FILL_DISABLED = "fill_disabled"  # PAPER_BAR_FILL_ENABLED=false
_UNAVAILABLE_FILL_TIMEOUT = "fill_timeout"  # 补数超过单次上限或整轮预算
_UNAVAILABLE_FILL_FAILED = "fill_failed"  # 数据源链全部失败 / 返回空
_UNAVAILABLE_SAVE_FAILED = "save_failed"  # 取到了但写入 stock_daily 失败
_UNAVAILABLE_NON_TRADING_DAY = "non_trading_day"  # 信号日不是交易日，本来就不会有 bar
_UNAVAILABLE_BUDGET_EXHAUSTED = "budget_exhausted"  # 整轮时间预算用完，信号留到下一轮
_T_PLUS_ONE = "t_plus_one"  # A 股 T+1：当日买入的股份当日不可卖

# 整轮预算用完、本轮没有尝试消费的信号。与 `_DATA_UNAVAILABLE` 一样不落已消费，
# 但单独计数，避免把「没排上队」误报成「行情缺失」。
_DEFERRED = "deferred"

# Disposition recorded when the session's range never reached the plan's limit
# price. The order is consumed (it is not a data gap), but no position is opened.
_NO_FILL = "no_fill"

# Fill resolution for a buy/add limit order, see `_entry_fill_price`.
_FILLED = "filled"
_FILL_UNAVAILABLE = "unavailable"

# 明确「想做但没做成」的三种成因，与 `ignored`（信号本身就是 hold/watch/avoid/alert，
# 无事可做）区分开。此前这几种一律记成 `ignored`（无持仓时买不进）或 `hold`（有持仓
# 时加不动），于是「账户没现金了」在页面上显示成「维持」——正好把话说反：用户看到
# 「维持」会以为系统认为无需动作，实际是买入被现金挡住了。
#
# 只改记录值、不改行为：这三种都照旧被消费（不重试、不触发重新估值，见
# `_PORTFOLIO_CHANGING_DISPOSITIONS`），也与 `_DATA_UNAVAILABLE` 的「可重试」正交。
# `disposition` 是 String(16) 的自由字符串，历史行保持旧值、不迁移；Web 对未知值
# 原样回退（`PaperRecordsList` 的 `disposition?.label ?? record.disposition`），
# 因此新旧值可以并存。
_NO_CASH = "no_cash"  # 目标权重内仍有空间，但账户可用现金已耗尽
_LOT_TOO_SMALL = "lot_too_small"  # 有现金/有持仓，但按最小交易单位取整后为 0
_NO_POSITION = "no_position"  # 收到 sell/reduce 信号，但没有可减的持仓
# 成交价已经打到/贴近计划止损：入场时点已错过计划的 5% 风险空间，买入只会
# 在下一轮被止损洗出。信号已消费（不重试），但不开仓。
_PLAN_INVALIDATED = "plan_invalidated"
# 账户已持有最大数量持仓（或同一标的处于止损冷却期），本次不新开仓。
_MAX_POSITIONS = "max_positions"
_STOP_LOSS_COOLDOWN = "stop_loss_cooldown"

# Per-account serialization locks. Paper writes (signal consumption, daily
# valuation, backfill, manual refresh) mutate cash/positions/trades across
# several independent commits. Without serialization, concurrent threads would
# lose cash/position updates (read-modify-write) or double-execute the same
# signal (the idempotency check + execution + record are separate commits). The
# lock registry is module-level, not per-instance, because callers create fresh
# PaperService() instances (e.g. the background valuation task) that must still
# share one lock per account.
_account_locks: Dict[int, threading.RLock] = {}
_account_locks_guard = threading.Lock()


def _account_lock(account_id: int) -> threading.RLock:
    with _account_locks_guard:
        lock = _account_locks.get(account_id)
        if lock is None:
            lock = threading.RLock()
            _account_locks[account_id] = lock
        return lock


# How long a caller waits for another *process* to finish mutating the same
# account before giving up. The lock is held for the duration of one signal
# consume / valuation; a backfill can hold it for minutes, in which case the
# caller should surface "busy" and retry later instead of writing concurrently.
_PAPER_CROSS_PROCESS_LOCK_TIMEOUT_SECONDS = 5.0


class PaperAccountBusy(RuntimeError):
    """Another process is currently mutating this paper account."""

    def __init__(self, account_id: int):
        self.account_id = account_id
        super().__init__(f"paper account {account_id} is busy in another process")


# Per-stock bar cache shared across ALL PaperService instances, so the daily
# valuation task, signal-consumption pipeline, backfill and manual refresh reuse
# one window instead of re-pulling DEFAULT_LOOKBACK_DAYS bars per run. This is
# module-level (not per-instance) for the same reason as _account_locks: callers
# create fresh PaperService() instances. Freshness is guarded by a window check
# (start <= as_of <= cached_end): a request past the loaded window (e.g. a new
# trading day) reloads, so bars never go stale across days. The cached upper
# bound is the *latest bar actually loaded*, not the ``date.today()`` used to
# query: the two differ whenever the newest session's bar has not landed yet,
# and a calendar-only bound would then mark that session as already covered and
# serve ``None`` for it for the rest of the process' life. An LRU cap bounds
# memory in a long-lived process.
_BAR_CACHE: Dict[str, Tuple[date, date, Dict[date, Dict[str, float]]]] = {}
_BAR_CACHE_LOCK = threading.Lock()
_BAR_CACHE_MAX_ENTRIES = 1024

# Paper fills are priced off the local ``stock_daily`` table only, so a code that
# was never analysed (e.g. a screening pick) has no bar at all and its buy signal
# would stay ``data_unavailable`` forever. When the local window is behind the
# signal date we fetch once through DataFetcherManager (multi-source fallback,
# same as backtest) and persist. Guard rails:
#   - only for recent signal dates, so a deep backfill replay cannot turn into a
#     per-bar network storm;
#   - one attempt per code per cooldown (success or failure), so a clicked
#     auto-trade with every source down costs one timeout, not one per loop;
#   - ``PAPER_BAR_FILL_ENABLED=false`` turns the fetch off entirely.
_BAR_FILL_MAX_AGE_DAYS = 45
_BAR_FILL_WINDOW_DAYS = 15
_BAR_FILL_COOLDOWN_SECONDS = 300.0
# 单次补数的等待上限：数据源链会退到很慢的兜底（实测 YfinanceFetcher 单次挂过 322s），
# 而补数发生在同步请求/盘后估值里，等太久会超前端 30s 超时并长时间占着账户锁。
_BAR_FILL_TIMEOUT_SECONDS = 20.0
# 手动「自动交易」是同步 HTTP 请求（前端 axios 默认 30s）。整轮只给 25s，
# 预算耗尽后剩余信号不消费、记为 deferred，交给下一轮/定时任务重试。
_AUTO_TRADE_BUDGET_SECONDS = 25.0
_BAR_FILL_ATTEMPTS: Dict[str, float] = {}
_BAR_FILL_ATTEMPTS_MAX_ENTRIES = 2048
# 最近一次补数失败的原因（code -> reason），供 `_unavailable_reason` 回显。
_BAR_FILL_LAST_ERROR: Dict[str, str] = {}
# 当前自动交易这一轮的截止时间（monotonic）。补数会把单次等待压到剩余预算内，
# 避免「预算还够就再等 20s」把总时长拖出前端超时。
_FILL_DEADLINE: ContextVar[Optional[float]] = ContextVar("paper_fill_deadline", default=None)


def clear_bar_cache_for_tests() -> None:
    """Clear the shared module-level bar cache (test isolation)."""
    with _BAR_CACHE_LOCK:
        _BAR_CACHE.clear()
        _BAR_FILL_ATTEMPTS.clear()
        _BAR_FILL_LAST_ERROR.clear()


class PaperService:
    """Core paper-trading engine (signal consumption + daily valuation + backfill)."""

    def __init__(
        self,
        db_manager: Optional[DatabaseManager] = None,
        paper_repo: Optional[PaperRepository] = None,
        decision_repo: Optional[DecisionSignalRepository] = None,
        position_weight: Optional[float] = None,
    ):
        self.db = db_manager or DatabaseManager.get_instance()
        self.paper_repo = paper_repo or PaperRepository(self.db)
        self.decision_repo = decision_repo or DecisionSignalRepository(self.db)
        # Position weight as a fraction of total assets (e.g. 0.20 == 20%).
        self.position_weight = position_weight if position_weight is not None else self._default_position_weight()
        self.max_positions = self._default_max_positions()
        self.stop_loss_cooldown_days = self._default_stop_loss_cooldown_days()
        self.min_screening_llm_score = self._default_screening_min_llm_score()
        # Cost model: charging nothing books every fill at an unreachable price.
        fee_enabled, commission_rate, slippage_bps, min_commission = self._fee_settings()
        self.fee_enabled = fee_enabled
        self.commission_rate = commission_rate
        self.slippage_bps = slippage_bps
        # A 股最低佣金（默认 5 元）。单笔金额小时它完全主导成本（2 万以下万1/万1.5/万2.5
        # 收的是同一个数），而当下很多券商免 5，所以它必须可配。
        self.min_commission = min_commission

    @staticmethod
    def _default_position_weight() -> float:
        """Resolve the default position weight from config, falling back to the constant."""
        try:
            from src.config import Config

            cfg = Config.get_instance()
            weight = float(getattr(cfg, "paper_position_weight", POSITION_WEIGHT) or POSITION_WEIGHT)
            return weight if 0 < weight <= 1.0 else POSITION_WEIGHT
        except Exception:  # pragma: no cover - defensive fallback
            return POSITION_WEIGHT

    @staticmethod
    def _default_max_positions() -> int:
        try:
            from src.config import Config

            cfg = Config.get_instance()
            value = int(getattr(cfg, "paper_max_positions", MAX_POSITIONS) or MAX_POSITIONS)
            return value if value > 0 else MAX_POSITIONS
        except Exception:  # pragma: no cover - defensive fallback
            return MAX_POSITIONS

    @staticmethod
    def _default_stop_loss_cooldown_days() -> int:
        try:
            from src.config import Config

            cfg = Config.get_instance()
            value = getattr(cfg, "paper_stop_loss_cooldown_days", STOP_LOSS_COOLDOWN_DAYS)
            return max(0, int(STOP_LOSS_COOLDOWN_DAYS if value is None else value))
        except Exception:  # pragma: no cover - defensive fallback
            return STOP_LOSS_COOLDOWN_DAYS

    @staticmethod
    def _default_screening_min_llm_score() -> float:
        try:
            from src.config import Config

            cfg = Config.get_instance()
            raw = getattr(cfg, "paper_screening_min_llm_score", None)
            if raw is None:
                return SCREENING_MIN_LLM_SCORE
            value = float(raw)
            return value if 0 <= value <= 100 else SCREENING_MIN_LLM_SCORE
        except Exception:  # pragma: no cover - defensive fallback
            return SCREENING_MIN_LLM_SCORE

    @staticmethod
    def _default_initial_capital() -> float:
        """Resolve the starting cash for a new account from config.

        Only new accounts consult this; an account that already exists keeps the
        capital it was opened with, so editing the config never rewrites live
        account data behind the user's back.
        """
        try:
            from src.config import Config

            cfg = Config.get_instance()
            capital = float(getattr(cfg, "paper_initial_capital", INITIAL_CAPITAL) or INITIAL_CAPITAL)
            return capital if capital > 0 else INITIAL_CAPITAL
        except Exception:  # pragma: no cover - defensive fallback
            return INITIAL_CAPITAL

    @staticmethod
    def _fee_settings() -> Tuple[bool, float, float, float]:
        """Resolve (fee_enabled, commission_rate, slippage_bps, min_commission)."""
        try:
            from src.config import Config

            cfg = Config.get_instance()
            min_commission = getattr(cfg, "paper_min_commission", MIN_COMMISSION)
            return (
                bool(getattr(cfg, "paper_fee_enabled", True)),
                float(getattr(cfg, "paper_commission_rate", COMMISSION_RATE) or 0.0),
                float(getattr(cfg, "paper_slippage_bps", SLIPPAGE_BPS) or 0.0),
                float(MIN_COMMISSION if min_commission is None else min_commission),
            )
        except Exception:  # pragma: no cover - defensive fallback
            return True, COMMISSION_RATE, SLIPPAGE_BPS, MIN_COMMISSION

    def _account_lock_path(self, account_id: int) -> Optional[str]:
        """Return the per-account lock file, or None when the DB has no file.

        The file lives next to the SQLite database instead of the repo root so
        test databases and deployments with custom ``DATABASE_PATH`` never
        contend with each other.
        """
        db_url = str(getattr(self.db, "_db_url", "") or "")
        db_file = ""
        if db_url.startswith("sqlite:///"):
            db_file = db_url[len("sqlite:///"):]
        elif db_url.startswith("sqlite://"):
            db_file = db_url[len("sqlite://"):]
        if not db_file:
            try:
                from src.config import get_config

                db_file = str(getattr(get_config(), "database_path", "") or "")
            except Exception:  # pragma: no cover - defensive fallback
                db_file = ""
        if not db_file or db_file == ":memory:":
            return None
        return f"{db_file}.paper.{int(account_id)}.lock"

    @contextmanager
    def _account_write_lock(self, account_id: int) -> Iterator[None]:
        """Serialize one account's write path across threads *and* processes.

        The in-process RLock stays the cheap first line of defence; the file
        lock is what keeps two uvicorn workers (or the scheduler plus a manual
        API call) from each committing a half-updated cash/position state. A
        committed half-update cannot be rolled back by the signal-unique index,
        so serializing the whole read-modify-write is the only safe option.
        """
        with _account_lock(account_id):
            lock_path = self._account_lock_path(account_id)
            if lock_path is None:
                yield
                return

            # Imported lazily: runtime_scheduler imports PaperService inside its
            # task functions, so a module-level import would create a cycle.
            from src.services.runtime_scheduler import CrossProcessAnalysisLock

            lock = CrossProcessAnalysisLock(lock_path)
            deadline = time.monotonic() + _PAPER_CROSS_PROCESS_LOCK_TIMEOUT_SECONDS
            while not lock.acquire():
                if time.monotonic() >= deadline:
                    raise PaperAccountBusy(account_id)
                time.sleep(0.05)
            try:
                yield
            finally:
                lock.release()

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------
    def get_or_create_account(self, initial_capital: Optional[float] = None) -> Dict[str, Any]:
        """Return the active account, creating it on first use.

        ``initial_capital`` only matters at creation time — an account that
        already exists is returned unchanged. Defaults to the configured
        ``PAPER_INITIAL_CAPITAL``.
        """
        if initial_capital is None:
            initial_capital = self._default_initial_capital()
        account = self.paper_repo.ensure_account(initial_capital=initial_capital)
        return self._account_payload(account)

    def get_existing_account_id(self, account_id: Optional[int] = None) -> Optional[int]:
        """Return an existing account id without creating or mutating anything.

        Read-only consumers must not fall back to ``ensure_account``: that
        INSERTs the default account on an empty database and rewrites nothing
        only by luck. With ``account_id`` given, the row must exist; otherwise
        the lowest-id active account is returned. ``None`` means "no such
        account" and callers should surface a notice instead of touching the DB.
        """
        if account_id is not None:
            account = self.paper_repo.get_account(int(account_id))
            return account.id if account is not None else None
        active = [
            account
            for account in self.paper_repo.list_accounts()
            if account.status == "active"
        ]
        if not active:
            return None
        return min(active, key=lambda account: account.id).id

    def reset_account(self, initial_capital: Optional[float] = None) -> Dict[str, Any]:
        """Archive every active account and open a fresh one, returning the new one.

        The old accounts are only marked `archived`: their positions, trades and
        equity snapshots stay in the database keyed by their own account id, so a
        reset never destroys history — it just moves it out of the way.
        ``ensure_account`` picks the lowest-id *active* account, so the successor
        becomes the one every other entry point reads.

        Nothing replays automatically: the new account is empty until signals are
        consumed live or ``backfill_history`` re-runs them over a chosen range.
        """
        if initial_capital is None:
            initial_capital = self._default_initial_capital()
        capital = float(initial_capital)
        if not math.isfinite(capital) or capital <= 0:
            raise ValueError("初始资金必须是大于 0 的有限数值")

        current = self.paper_repo.ensure_account()
        # Serialize on the account being replaced so two concurrent resets cannot
        # both archive the same row and each open a successor.
        with self._account_write_lock(current.id):
            for stale in self.paper_repo.list_accounts():
                if stale.status == "active":
                    self.paper_repo.update_account(stale.id, {"status": "archived"})
            account = self.paper_repo.ensure_account(initial_capital=capital)

        logger.info(
            "paper account reset: archived active account(s) up to %s, opened %s with initial capital %s",
            current.id,
            account.id,
            capital,
        )
        return self._account_payload(account)

    def process_signal(self, signal_id: int, account_id: Optional[int] = None) -> Dict[str, Any]:
        """Consume a single decision signal into the paper account (idempotent).

        ``account_id`` lets callers that already resolved a specific account
        (the daily auto-trade pass) avoid silently falling back to the active
        account when the requested one is archived or missing.
        """
        signal = self.decision_repo.get(signal_id)
        if signal is None:
            return {"status": "not_found"}
        if account_id is not None:
            account = self.paper_repo.get_account(int(account_id))
            if account is None or account.status != "active":
                return {"status": "account_not_found", "account_id": account_id}
        else:
            account = self.paper_repo.ensure_account()

        # Serialize the whole consume (dedup-check -> execute -> record) per
        # account so concurrent consumers of the same signal cannot both buy.
        try:
            return self._process_signal_locked(account, signal)
        except PaperAccountBusy:
            return {
                "status": "busy",
                "signal_id": signal.id,
                "account_id": account.id,
            }

    def _signal_already_consumed(self, account_id: int, signal: DecisionSignalRecord) -> bool:
        """Return True when this exact signal (id + action) was already consumed.

        ``decision_signals.id`` 在 SQLite 上没有 AUTOINCREMENT（见 ``src/storage.py``
        的 ``DecisionSignalRecord``），历史被删除后会释放 id，新信号可能占用同一个 id。
        ``paper_signals`` 的唯一键是 (account_id, signal_id)，只看 id 会把复用 id 的新
        信号当成「已处理」永久跳过（表现为模拟盘一直不成交）。这里再比一次 action：
        不一致说明旧记录属于另一条已被删除的信号，清掉后按新信号处理。
        """
        existing = self.paper_repo.get_signal_record(account_id, signal.id)
        if existing is None:
            return False
        if existing.action == signal.action:
            return True
        logger.info(
            "paper: signal #%s 的消费记录属于另一条已删除的信号（记录 action=%s，当前 action=%s），按新信号重新处理",
            signal.id,
            existing.action,
            signal.action,
        )
        self.paper_repo.delete_signal_record(account_id, signal.id)
        return False

    def _process_signal_locked(self, account, signal: DecisionSignalRecord) -> Dict[str, Any]:
        with self._account_write_lock(account.id):
            # The account row was read before the lock. A concurrent reset may
            # have archived it, or another writer (daily valuation / auto trade)
            # may have changed cash while we waited. Always re-read inside the
            # lock: writing cash from a stale in-memory snapshot would overwrite
            # the other writer's update (e.g. lose stop-loss sale proceeds).
            fresh = self.paper_repo.get_account(account.id)
            if fresh is None or fresh.status != "active":
                return {"status": "account_not_found", "account_id": account.id}
            account = fresh
            if self._signal_already_consumed(account.id, signal):
                return {"status": "skipped", "signal_id": signal.id}

            as_of = self._signal_trade_date(signal)
            disposition = self._handle_signal(account, signal, as_of)

            # Data-source failure (no price): do not mark the signal consumed, so
            # a later run can retry instead of permanently dropping a fill.
            if disposition == _DATA_UNAVAILABLE:
                return {
                    "status": _DATA_UNAVAILABLE,
                    "signal_id": signal.id,
                    "action": signal.action,
                    "disposition": disposition,
                    "reason": self._unavailable_reason(signal.stock_code, as_of),
                }

            self.paper_repo.add_signal_record(account.id, signal.id, signal.action, disposition)

            # Only re-value when the position actually changed; hold/ignored leave
            # the portfolio untouched.
            if disposition in _PORTFOLIO_CHANGING_DISPOSITIONS:
                self._valuate(account, as_of)
            return {
                "status": "processed",
                "signal_id": signal.id,
                "action": signal.action,
                "disposition": disposition,
            }

    def run_daily_valuation(
        self,
        account_id: int,
        as_of_date: Optional[date] = None,
        force: bool = False,
    ) -> Dict[str, Any]:
        """Mark-to-market all open positions for a date and record a snapshot.

        By default the valuation is idempotent per day: an existing snapshot for
        ``as_of`` short-circuits. Pass ``force=True`` (e.g. from the manual refresh
        button) to re-price today even if a snapshot already exists.
        """
        account = self.paper_repo.get_account(account_id) or self.paper_repo.ensure_account()
        # Serialize valuation against signal consumption / backfill on the same
        # account so a stop-loss exit and a concurrent signal cannot interleave.
        with self._account_write_lock(account.id):
            # Re-read inside the lock: the row loaded above may predate another
            # writer's cash/position update, and this valuation writes both the
            # post-exit cash and the daily equity snapshot.
            fresh = self.paper_repo.get_account(account.id)
            if fresh is not None:
                account = fresh
            as_of = as_of_date or self.resolve_valuation_date(account)
            if not force and self.paper_repo.has_snapshot(account.id, as_of):
                # 已有当日快照时复用其数据，但补齐 trade_date 以满足 PaperValuationResponse。
                snap = self.get_snapshot(account.id)
                return {
                    "account_id": snap["account_id"],
                    "trade_date": as_of.isoformat(),
                    "cash": snap["cash"],
                    "market_value": snap["market_value"],
                    "net_value": snap["net_value"],
                    "return_pct": snap["return_pct"],
                    "status": "ok",
                    "missing_symbols": [],
                    "snapshot_written": False,
                }

            return self._valuate(account, as_of)

    def resolve_valuation_date(self, account) -> date:
        """Resolve the latest date on which *every* held market has closed.

        A single date for the whole portfolio must wait for the slowest market:
        with A股 + 美股 positions, using the first position's market would write
        a "today" snapshot while the US session is still open, marking those
        positions at a stale price. Taking the minimum completed session across
        all held markets avoids recording that partial snapshot. Falls back to
        today when the account has no open position or a calendar is unavailable.
        """
        positions = self.paper_repo.list_open_positions(account.id)
        if not positions:
            # 空仓时没有持仓市场可参考，按 A 股交易日历取最近一个已收盘交易日。
            # 直接返回自然日会让周末/节假日也写快照，净值曲线出现无意义的平点。
            try:
                return get_effective_trading_date("cn")
            except Exception:  # pragma: no cover - calendar failure; fall back to local today
                logger.warning("paper: resolve_valuation_date fallback to today", exc_info=True)
                return date.today()

        dates: List[date] = []
        for position in positions:
            market = position.market or get_market_for_stock(position.stock_code)
            try:
                dates.append(get_effective_trading_date(market))
            except Exception:  # pragma: no cover - calendar failure; fall back to local today
                logger.warning("paper: resolve_valuation_date fallback to today", exc_info=True)
                dates.append(date.today())
        return min(dates)

    def latest_snapshot_date(self, account_id: int) -> Optional[date]:
        """Return the most recent equity-snapshot date, or None if none exists."""
        return self.paper_repo.latest_snapshot_date(account_id)

    def backfill_history(
        self,
        account_id: int,
        from_date: date,
        to_date: Optional[date] = None,
    ) -> Dict[str, Any]:
        """Replay past decision signals chronologically to reconstruct history."""
        account = self.paper_repo.get_account(account_id) or self.paper_repo.ensure_account()
        to = to_date or date.today()
        signals = self._signals_in_range(from_date, to)
        logger.info("paper backfill: replaying %d signals in %s..%s", len(signals), from_date, to)

        processed = 0
        unavailable = 0
        # Serialize the whole replay per account so it never interleaves with live
        # signal consumption or the valuation task on the same account.
        with self._account_write_lock(account.id):
            # Reload inside the lock; waiting for the lock may have spanned other
            # trades, and replaying against stale cash would overwrite them.
            fresh = self.paper_repo.get_account(account.id)
            if fresh is not None:
                account = fresh
            for signal in signals:
                if self._signal_already_consumed(account.id, signal):
                    continue
                as_of = self._signal_trade_date(signal)
                # 回填是重放，一次可能落几百笔成交，全程静音（notify=False）。
                disposition = self._handle_signal(account, signal, as_of, notify=False)
                if disposition == _DATA_UNAVAILABLE:
                    # 不记已消费，留给后续回填/运行重试，避免瞬时数据缺失永久丢单。
                    unavailable += 1
                    continue
                self.paper_repo.add_signal_record(account.id, signal.id, signal.action, disposition)
                if disposition in _PORTFOLIO_CHANGING_DISPOSITIONS:
                    self._valuate(account, as_of, notify=False)
                processed += 1

        return {
            "signals_unavailable": unavailable,

            "account_id": account.id,
            "from_date": from_date.isoformat(),
            "to_date": to.isoformat(),
            "signals_replayed": processed,
            "snapshot": self.get_snapshot(account.id),
        }

    def auto_trade_once(
        self,
        account_id: Optional[int] = None,
        *,
        lookback_days: int = 7,
        now: Optional[datetime] = None,
    ) -> Dict[str, Any]:
        """Consume recent active signals once, sells before buys, buys by score.

        This is the daily automation entry point. It does not invent decisions:
        it only executes the actions already emitted by the analysis pipeline.
        ``process_signal`` keeps the existing idempotency and per-account lock,
        so calling this twice on the same day is safe.
        """
        account = (
            self.paper_repo.get_account(int(account_id))
            if account_id is not None
            else self.paper_repo.ensure_account()
        )
        if account is None or account.status != "active":
            return {"status": "account_not_found", "account_id": account_id}

        # decision_signals.created_at is stored as UTC-naive; use the same clock
        # for the lookback window instead of local wall time.
        now_dt = now or utc_naive_now()
        since = now_dt - timedelta(days=max(1, int(lookback_days)))
        signals = self._active_signals_since(since, now_dt)

        # Do not replay a signal whose intended session is already in the past:
        # process_signal values the *whole* account at as_of, so filling an old
        # signal would roll current positions back to an old close and rewrite a
        # historical snapshot. Older signals remain available for explicit backfill.
        current_signals: List[DecisionSignalRecord] = []
        stale_skipped = 0
        for signal in signals:
            if self._is_current_signal_session(signal, now_dt):
                current_signals.append(signal)
            else:
                stale_skipped += 1

        # Preserve chronological order within one stock. Moving every sell ahead
        # of every buy would turn "buy then sell" into "sell (no position) then
        # buy", leaving a position that should have been closed.
        actionable = [
            signal for signal in current_signals
            if signal.action in ("buy", "add", "sell", "reduce")
        ]
        groups: Dict[str, List[DecisionSignalRecord]] = {}
        for signal in actionable:
            groups.setdefault(signal.stock_code, []).append(signal)
        ordered_groups: List[List[DecisionSignalRecord]] = []
        for items in groups.values():
            items.sort(key=lambda signal: (signal.created_at or datetime.min, signal.id))
            ordered_groups.append(items)
        # Groups with a sell/reduce go first to free cash, but keep each stock's
        # internal chronology intact; buy-only groups stay score-ordered.
        def group_sort_key(items: List[DecisionSignalRecord]) -> tuple:
            has_sell = any(signal.action in ("sell", "reduce") for signal in items)
            best_score = max(
                (int(signal.score) if signal.score is not None else -1)
                for signal in items
            )
            return (
                0 if has_sell else 1,
                -best_score if not has_sell else 0,
                items[0].created_at or datetime.min,
                items[0].id,
            )

        ordered_groups.sort(key=group_sort_key)
        ordered = [signal for items in ordered_groups for signal in items]

        processed = 0
        skipped = 0
        unavailable = 0
        deferred = 0
        errors = 0
        unavailable_reasons: Dict[str, int] = {}
        results: List[Dict[str, Any]] = []
        # 整轮预算：手动触发是同步请求，必须在 axios 超时前返回；预算用完的信号
        # 不消费、记为 deferred，由下一轮自动交易/定时任务继续。
        deadline = (
            time.monotonic() + _AUTO_TRADE_BUDGET_SECONDS
            if _AUTO_TRADE_BUDGET_SECONDS and _AUTO_TRADE_BUDGET_SECONDS > 0
            else None
        )
        for signal in ordered:
            if deadline is not None and time.monotonic() >= deadline:
                deferred += 1
                results.append({
                    "signal_id": signal.id,
                    "stock_code": signal.stock_code,
                    "action": signal.action,
                    "status": _DEFERRED,
                    "disposition": None,
                    "reason": _UNAVAILABLE_BUDGET_EXHAUSTED,
                })
                continue
            token = _FILL_DEADLINE.set(deadline) if deadline is not None else None
            try:
                # Pin the resolved account: without it process_signal falls back
                # to the lowest-id active account, which may differ from the one
                # this pass validated (e.g. an explicitly requested account).
                outcome = self.process_signal(signal.id, account_id=account.id)
            except Exception as exc:
                # One malformed signal must not abort the whole daily pass; keep
                # the remaining candidates eligible.
                errors += 1
                logger.warning(
                    "paper auto trade signal failed: signal_id=%s stock_code=%s error=%s",
                    signal.id,
                    signal.stock_code,
                    exc,
                )
                results.append({
                    "signal_id": signal.id,
                    "stock_code": signal.stock_code,
                    "action": signal.action,
                    "status": "error",
                    "error": str(exc),
                })
                continue
            finally:
                if token is not None:
                    _FILL_DEADLINE.reset(token)
            status = str(outcome.get("status") or "")
            if status == "processed":
                processed += 1
            elif status == "skipped":
                skipped += 1
            elif status == _DATA_UNAVAILABLE:
                unavailable += 1
            elif status in ("busy", "account_not_found"):
                # Another process holds the account lock, or the account was
                # archived mid-pass. Count it as an error so the scheduler keeps
                # the day's pass open and retries next tick instead of marking it
                # complete without executing the signal.
                errors += 1
            results.append({
                "signal_id": signal.id,
                "stock_code": signal.stock_code,
                "action": signal.action,
                "status": status,
                "disposition": outcome.get("disposition"),
                "reason": outcome.get("reason"),
            })
            reason = outcome.get("reason")
            if status == _DATA_UNAVAILABLE and reason:
                unavailable_reasons[reason] = unavailable_reasons.get(reason, 0) + 1

        return {
            "status": "ok",
            "account_id": account.id,
            "lookback_days": max(1, int(lookback_days)),
            "signals_seen": len(ordered),
            "stale_skipped": stale_skipped,
            "processed": processed,
            "skipped": skipped,
            "unavailable": unavailable,
            "unavailable_reasons": unavailable_reasons,
            "deferred": deferred,
            "errors": errors,
            "results": results,
        }

    def auto_buy_screening_run(
        self,
        run: Dict[str, Any],
        *,
        top_n: int = 3,
        now: Optional[datetime] = None,
    ) -> Dict[str, Any]:
        """Turn a screening run's top picks into paper buy signals and consume them.

        Screening picks are ordinary decision signals, so they reuse the same
        idempotency, position sizing, fee model and cross-process lock as report
        signals. A pick never opens a position directly here: it is persisted
        with ``trace_id=screening:<run_id>`` first, which makes re-running the
        same screening run a no-op instead of buying twice.
        """
        run_id = str(run.get("run_id") or "").strip()
        candidates = run.get("candidates")
        if not run_id or not isinstance(candidates, list):
            return {"status": "invalid_run", "run_id": run_id, "processed": 0}
        if bool(run.get("snapshot_stale")) or bool(run.get("snapshot_fallback_used")):
            # 选股快照来自 last-good 回退（或已标记过期）时，价格基准可能已过时；
            # 这类运行只留给研究页展示，不能转成模拟盘买入信号。
            return {
                "status": "stale_snapshot",
                "run_id": run_id,
                "processed": 0,
                "signals_created": 0,
                "reason": (
                    "snapshot_stale"
                    if bool(run.get("snapshot_stale"))
                    else "snapshot_fallback_used"
                ),
            }

        account_id = self.get_existing_account_id()
        if account_id is None:
            # Do not create an account from a screening run: paper trading stays
            # opted-in by visiting the page or by the existing scheduler task.
            return {"status": "no_account", "run_id": run_id, "processed": 0}
        account = self.paper_repo.get_account(account_id)
        if account is None or account.status != "active":
            return {"status": "no_account", "run_id": run_id, "processed": 0}

        limit = max(1, min(int(top_n or 3), 20))
        run_market = str(run.get("market") or "").strip().lower() or None
        min_llm_score = self.min_screening_llm_score
        qualified: List[Dict[str, Any]] = []
        for item in candidates:
            if not isinstance(item, dict) or not str(item.get("code") or "").strip():
                continue
            if min_llm_score > 0:
                raw_llm_score = item.get("llm_score")
                if raw_llm_score is None:
                    continue
                try:
                    llm_score = float(raw_llm_score)
                except (TypeError, ValueError):
                    continue
                if not math.isfinite(llm_score) or llm_score < min_llm_score:
                    continue
            qualified.append(item)
        selected = qualified[:limit]

        from src.services.decision_signal_service import DecisionSignalService

        signal_service = DecisionSignalService(db_manager=self.db)
        created_at = now or utc_naive_now()

        results: List[Dict[str, Any]] = []
        signals_created = processed = skipped = unavailable = errors = 0
        for item in selected:
            code = str(item.get("code") or "").strip()
            market = get_market_for_stock(code) or run_market
            price = self._optional_positive_float(item.get("price"))
            score = self._clamp_score(item.get("score") or item.get("screen_score"))
            llm_score = self._optional_positive_float(item.get("llm_score"))
            confidence = self._optional_unit_float(item.get("llm_confidence"))
            if confidence is None:
                confidence = round(score / 100.0, 4)
            risk_flags = self._text_list(item.get("risk_flags")) + self._text_list(item.get("llm_risks"))
            payload: Dict[str, Any] = {
                "stock_code": code,
                "stock_name": str(item.get("name") or "").strip() or None,
                "market": market,
                "source_type": "analysis",
                "source_agent": "screening",
                "trace_id": f"screening:{run_id}",
                "trigger_source": "screening",
                "action": "buy",
                "confidence": confidence,
                "score": score,
                "horizon": "3d",
                # Keep expiry on the same clock as the run instead of the
                # service's wall clock, so a replayed/test-created run expires
                # three days after its own created_at.
                "expires_at": created_at + timedelta(days=3),
                "stop_loss": round(price * (1 - _SCREENING_STOP_LOSS_PCT), 2) if price else None,
                "target_price": round(price * (1 + _SCREENING_TAKE_PROFIT_PCT), 2) if price else None,
                "reason": self._first_text(
                    item.get("reason"),
                    item.get("llm_thesis"),
                    item.get("llm_style_fit"),
                ),
                "risk_summary": "；".join(risk_flags) or None,
                "catalyst_summary": "；".join(self._text_list(item.get("llm_catalysts"))) or None,
                "watch_conditions": "；".join(self._text_list(item.get("llm_watch_items"))) or None,
                "invalidation": "；".join(self._text_list(item.get("llm_invalidators"))) or None,
                "evidence": {"factor_scores": item.get("factor_scores") or {}},
                "metadata": {
                    "screening_run_id": run_id,
                    "screening_strategy": run.get("strategy"),
                    "screening_rank": item.get("rank"),
                    "screen_score": item.get("screen_score"),
                    "llm_score": llm_score,
                    "screening_price": price,
                    # Exit bracket as percentages. The fill happens on a later
                    # session and can gap away from `screening_price`, so the
                    # paper account re-applies these to the actual fill instead
                    # of reusing absolute levels derived from the signal bar.
                    "stop_loss_pct": _SCREENING_STOP_LOSS_PCT,
                    "take_profit_pct": _SCREENING_TAKE_PROFIT_PCT,
                    "screening_change_pct": item.get("change_pct"),
                    "risk_level": item.get("risk_level"),
                    "risk_flags": item.get("risk_flags") or [],
                },
                "_created_at_override": created_at,
            }
            try:
                write = signal_service.create_signal(payload)
                signal_id = int(write["item"]["id"])
                if write.get("created"):
                    signals_created += 1
                outcome = self.process_signal(signal_id, account_id=account.id)
                status = str(outcome.get("status") or "")
                if status == "processed":
                    processed += 1
                elif status == "skipped":
                    skipped += 1
                elif status == _DATA_UNAVAILABLE:
                    unavailable += 1
                else:
                    errors += 1
                results.append({
                    "signal_id": signal_id,
                    "stock_code": code,
                    "status": status,
                    "disposition": outcome.get("disposition"),
                })
            except Exception as exc:
                errors += 1
                logger.warning(
                    "paper screening auto-buy failed: run_id=%s stock_code=%s error=%s",
                    run_id,
                    code,
                    exc,
                )
                results.append({
                    "stock_code": code,
                    "status": "error",
                    "error": str(exc),
                })

        logger.info(
            "paper screening auto-buy: run_id=%s account=%s candidates=%s created=%s processed=%s unavailable=%s",
            run_id,
            account.id,
            len(selected),
            signals_created,
            processed,
            unavailable,
        )
        return {
            "status": "ok",
            "run_id": run_id,
            "account_id": account.id,
            "candidates": len(selected),
            "signals_created": signals_created,
            "processed": processed,
            "skipped": skipped,
            "unavailable": unavailable,
            "errors": errors,
            "results": results,
        }

    @staticmethod
    def _optional_positive_float(value: Any) -> Optional[float]:
        try:
            number = float(value)
        except (TypeError, ValueError):
            return None
        return number if math.isfinite(number) and number > 0 else None

    @staticmethod
    def _optional_unit_float(value: Any) -> Optional[float]:
        try:
            number = float(value)
        except (TypeError, ValueError):
            return None
        if not math.isfinite(number) or not 0.0 <= number <= 1.0:
            return None
        return number

    @staticmethod
    def _clamp_score(value: Any) -> int:
        try:
            number = int(round(float(value)))
        except (TypeError, ValueError):
            return 0
        return max(0, min(100, number))

    @staticmethod
    def _text_list(value: Any) -> List[str]:
        if not isinstance(value, list):
            return []
        return [str(item).strip() for item in value if str(item).strip()]

    @staticmethod
    def _first_text(*values: Any) -> Optional[str]:
        for value in values:
            text = str(value or "").strip()
            if text:
                return text[:2000]
        return None

    def _is_current_signal_session(self, signal: DecisionSignalRecord, now: datetime) -> bool:
        """True when the signal's intended fill session is still the latest one."""
        market = signal.market or get_market_for_stock(signal.stock_code)
        now_aware = now if now.tzinfo is not None else now.replace(tzinfo=timezone.utc)
        try:
            latest = get_effective_trading_date(market, current_time=now_aware)
        except Exception:  # pragma: no cover - calendar failure; keep the signal eligible
            return True
        return self._signal_trade_date(signal) >= latest

    def _active_signals_since(
        self,
        created_from: datetime,
        created_to: datetime,
    ) -> List[DecisionSignalRecord]:
        rows: List[DecisionSignalRecord] = []
        page = 1
        while True:
            batch, _ = self.decision_repo.list(
                created_from=created_from,
                created_to=created_to,
                status="active",
                page=page,
                page_size=100,
            )
            rows.extend(batch)
            if len(batch) < 100:
                break
            page += 1
        return rows

    def get_snapshot(self, account_id: int) -> Dict[str, Any]:
        account = self.paper_repo.get_account(account_id) or self.paper_repo.ensure_account()
        positions = self.paper_repo.list_open_positions(account.id)
        market_value = sum(float(p.market_value or 0) for p in positions)
        net_value = float(account.cash or 0) + market_value
        return_pct = (
            (net_value / account.initial_capital - 1.0) * 100
            if account.initial_capital
            else 0.0
        )
        return {
            "account_id": account.id,
            "cash": float(account.cash or 0),
            "market_value": market_value,
            "net_value": net_value,
            "return_pct": round(return_pct, 4),
            "initial_capital": float(account.initial_capital),
            "open_position_count": len(positions),
        }

    def get_equity_curve(
        self, account_id: int, start: Optional[date] = None, end: Optional[date] = None
    ) -> List[Dict[str, Any]]:
        snaps = self.paper_repo.list_snapshots(account_id, start=start, end=end)
        return [
            {
                "trade_date": s.trade_date.isoformat(),
                "net_value": round(float(s.net_value or 0), 4),
                "return_pct": s.return_pct,
            }
            for s in snaps
        ]

    def get_positions(self, account_id: int, limit: int = 200) -> List[Dict[str, Any]]:
        positions = self.paper_repo.list_positions(account_id, limit=limit)
        rows: List[Dict[str, Any]] = []
        for p in positions:
            realized_pnl: Optional[float] = None
            realized_pnl_pct: Optional[float] = None
            if p.status == "closed":
                realized_pnl, realized_pnl_pct = self._closed_position_realized(p)
            rows.append(
                {
                    "stock_code": p.stock_code,
                    "stock_name": p.stock_name,
                    "market": p.market,
                    "quantity": float(p.quantity or 0),
                    "avg_cost": p.avg_cost,
                    "current_price": p.current_price,
                    "market_value": p.market_value,
                    "entry_date": p.entry_date.isoformat() if p.entry_date else None,
                    "stop_loss": p.stop_loss,
                    "target_price": p.target_price,
                    "status": p.status,
                    "realized_pnl": realized_pnl,
                    "realized_pnl_pct": realized_pnl_pct,
                }
            )
        return rows

    def _closed_position_realized(
        self, position
    ) -> Tuple[Optional[float], Optional[float]]:
        """Return the realized P&L of one closed position and its percentage.

        New rows carry the accumulated values written when shares were reduced or
        closed, so partial exits are included. Legacy rows (NULL) fall back to
        this row's own average cost and close price minus an estimated sell fee.

        Never aggregate by stock code: closing a position and later reopening the
        same code used to fold the new position's buy cost into the old closed
        row, retroactively rewriting its P&L.
        """
        if position.realized_pnl is not None:
            pnl = round(float(position.realized_pnl), 2)
            basis = float(position.realized_cost_basis or 0.0)
            return pnl, (round(pnl / basis * 100, 2) if basis > 0 else None)

        cost = position.avg_cost
        close = position.current_price
        quantity = position.quantity
        if cost is None or close is None or quantity is None or quantity <= 0:
            return None, None
        basis = float(cost) * float(quantity)
        proceeds = float(close) * float(quantity)
        fee = self._fee_for(proceeds, "sell", getattr(position, "market", None))
        pnl = round(proceeds - fee - basis, 2)
        return pnl, (round(pnl / basis * 100, 2) if basis > 0 else None)

    @staticmethod
    def _accumulated_realized_fields(
        position, quantity: float, sell_amount: float, sell_fee: float
    ) -> Dict[str, float]:
        """Fields persisted on one reduce/close.

        Realized = 卖出净回款（扣卖出费）− 本仓位卖出股份的成本基数。`avg_cost`
        已含买入费，因此不再额外调整买入侧；多次减仓会在这两个字段上累计，
        后续重新开仓同一代码不会影响已平仓记录的盈亏。
        """
        cost_basis = float(getattr(position, "avg_cost", None) or 0.0) * float(quantity)
        pnl = (float(sell_amount) - float(sell_fee)) - cost_basis
        previous_pnl = float(getattr(position, "realized_pnl", None) or 0.0)
        previous_basis = float(getattr(position, "realized_cost_basis", None) or 0.0)
        return {
            "realized_pnl": round(previous_pnl + pnl, 2),
            "realized_cost_basis": round(previous_basis + cost_basis, 2),
        }

    def get_trades(self, account_id: int, page: int = 1, limit: int = 50) -> Dict[str, Any]:
        trades = self.paper_repo.list_trades(account_id, page=page, limit=limit)
        items = [
            {
                "stock_code": t.stock_code,
                "stock_name": t.stock_name,
                "side": t.side,
                "quantity": float(t.quantity or 0),
                "price": t.price,
                "amount": t.amount,
                "fee": t.fee or 0.0,
                "trade_date": t.trade_date.isoformat(),
                # 记录时间（UTC，带时区）让前端能显示具体时分；老记录可能为 NULL。
                "created_at": (
                    t.created_at.replace(tzinfo=timezone.utc).isoformat() if t.created_at else None
                ),
                "reason": t.reason,
            }
            for t in trades
        ]
        return {"items": items, "total": self.paper_repo.count_trades(account_id)}

    def get_signals(self, account_id: int, page: int = 1, limit: int = 50) -> Dict[str, Any]:
        records = self.paper_repo.list_signal_records(account_id, page=page, limit=limit)
        signal_ids = [r.signal_id for r in records if r.signal_id]
        signals_by_id = self.decision_repo.get_by_ids(signal_ids)
        items = [
            {
                "signal_id": r.signal_id,
                "action": r.action,
                "disposition": r.disposition,
                "processed_at": r.processed_at.isoformat(),
                "stock_code": (
                    signals_by_id[r.signal_id].stock_code if r.signal_id in signals_by_id else None
                ),
                "stock_name": (
                    signals_by_id[r.signal_id].stock_name if r.signal_id in signals_by_id else None
                ),
            }
            for r in records
        ]
        return {"items": items, "total": self.paper_repo.count_signal_records(account_id)}

    # ------------------------------------------------------------------
    # Core signal handling
    # ------------------------------------------------------------------
    def _notify_fill(self, account, trade, disposition: str, notify: bool) -> None:
        """Push one live fill to the configured channels.

        `notify=False` is the backfill path: a replay can emit hundreds of fills
        and pushing each one would flood the channels. The notifier itself never
        raises, and its own enabled/disabled gate lives in `paper_notify`.
        """
        if not notify or trade is None:
            return
        send_paper_fill_notification(
            trade,
            cash_after=float(getattr(account, "cash", 0.0) or 0.0),
            disposition=disposition,
        )

    def _handle_signal(
        self, account, signal: DecisionSignalRecord, as_of: date, notify: bool = True
    ) -> str:
        action = signal.action
        if action in _OPEN_ACTIONS:
            return self._open_or_add(account, signal, as_of, notify=notify)
        if action == "sell":
            return self._reduce_position(account, signal, as_of, fraction=1.0, notify=notify)
        if action == "reduce":
            return self._reduce_position(account, signal, as_of, fraction=0.5, notify=notify)
        # hold / watch / avoid / alert -> no position change
        return "ignored"

    def _open_or_add(
        self, account, signal: DecisionSignalRecord, as_of: date, notify: bool = True
    ) -> str:
        code = signal.stock_code
        position = self.paper_repo.get_open_position(account.id, code)
        if position is None:
            if (
                self.stop_loss_cooldown_days > 0
                and self._in_stop_loss_cooldown(account.id, code, as_of)
            ):
                return _STOP_LOSS_COOLDOWN
            if len(self.paper_repo.list_open_positions(account.id)) >= self.max_positions:
                return _MAX_POSITIONS
        bar = self._bar_for(code, as_of)
        if bar is None:
            # 拿不到当日行情 bar（数据源尚未落库）属瞬时不可用，区别于真正的观望：
            # 不落已消费，留给后续轮次重试（见 process_signal / backfill_history）。
            return _DATA_UNAVAILABLE
        fill_status, buy_price = self._entry_fill_price(
            signal, bar, self._fill_price_basis(signal)
        )
        if fill_status == _FILL_UNAVAILABLE:
            # bar 存在但缺 open/low，无法判定限价单是否成交，按数据不可用重试。
            return _DATA_UNAVAILABLE
        if fill_status != _FILLED or not buy_price or buy_price <= 0:
            return _NO_FILL
        buy_price = self._apply_slippage(buy_price, "buy")
        if signal.entry_high and float(signal.entry_high) > 0:
            # 限价买单不会成交在限价之上：滑点最多吃掉成交价优于限价的那部分。
            buy_price = min(buy_price, float(signal.entry_high))
        if not self._fill_keeps_plan_valid(signal, buy_price):
            # 信号生成后价格已经走到计划止损附近/之下，计划失效；不要再买入。
            return _PLAN_INVALIDATED

        total = self._net_value(account)
        target_value = total * self.position_weight
        available_cash = max(float(account.cash or 0), 0.0)
        spendable = self._spendable_cash(available_cash, signal.market)

        if position is None:
            # Cap the buy to what cash actually covers; lot rounding never exceeds this.
            spend = min(target_value, spendable)
            if spend <= 0:
                return _NO_CASH
            quantity = self._buy_quantity(spend, buy_price, market=signal.market)
            if quantity <= 0:
                return _LOT_TOO_SMALL
            amount = buy_price * quantity
            fee = self._fee_for(amount, "buy", signal.market)
            stop_loss, target_price = self._planned_exit_levels(signal, buy_price)
            self.paper_repo.upsert_position(
                account.id,
                code,
                {
                    "stock_name": signal.stock_name,
                    "market": signal.market,
                    "quantity": quantity,
                    # 成本价含买入费用，与券商展示口径一致；否则已实现盈亏对不上现金变动。
                    "avg_cost": (amount + fee) / quantity,
                    "current_price": buy_price,
                    "market_value": amount,
                    "open_signal_id": signal.id,
                    "entry_date": as_of,
                    "stop_loss": stop_loss,
                    "target_price": target_price,
                    "status": "open",
                },
            )
            self._apply_cash(account, -(amount + fee))
            trade = self.paper_repo.add_trade(
                account.id,
                signal_id=signal.id,
                stock_code=code,
                stock_name=signal.stock_name,
                side="buy",
                quantity=quantity,
                price=buy_price,
                amount=amount,
                fee=fee,
                trade_date=as_of,
                reason="signal_action",
            )
            self._notify_fill(account, trade, "opened", notify)
            return "opened"

        # Add to an existing position: never push past the target weight, and never
        # spend more than the cash on hand. Both bound runaway `add` accumulation.
        current_value = float(position.market_value or 0)
        if current_value >= target_value:
            return "hold"
        spend = min(target_value - current_value, spendable)
        if spend <= 0:
            # 防御分支：`position_weight` 被 `_default_position_weight` 夹在 (0, 1]，
            # 且现金不会被花成负数，所以「现金耗尽」通常已经先被上面的目标权重闸门
            # 拦成 `hold`（现金为 0 时 `target_value = weight * current_value <= current_value`）。
            # 只有持仓行的 `market_value` 落在退化状态（本仓为 0 而净值仍来自别处）时才会走到这里。
            return _NO_CASH
        quantity = self._buy_quantity(spend, buy_price, market=signal.market)
        if quantity <= 0:
            return _LOT_TOO_SMALL
        prev_qty = float(position.quantity or 0)
        prev_cost = float(position.avg_cost or buy_price)
        new_qty = prev_qty + quantity
        amount = buy_price * quantity
        fee = self._fee_for(amount, "buy", signal.market)
        # 原成本已含费，本次也在摊薄里带上本次费用，保持加权口径一致。
        new_cost = (prev_cost * prev_qty + amount + fee) / new_qty
        fields: Dict[str, Any] = {
            "quantity": new_qty,
            "avg_cost": new_cost,
            "current_price": buy_price,
            "market_value": buy_price * new_qty,
        }
        # 加仓信号可能带来新的风控线；有则更新，避免止损/目标一直钉死在开仓那天。
        if signal.stop_loss is not None:
            fields["stop_loss"] = signal.stop_loss
        if signal.target_price is not None:
            fields["target_price"] = signal.target_price
        self.paper_repo.upsert_position(account.id, code, fields)
        self._apply_cash(account, -(amount + fee))
        trade = self.paper_repo.add_trade(
            account.id,
            signal_id=signal.id,
            stock_code=code,
            stock_name=signal.stock_name,
            side="buy",
            quantity=quantity,
            price=buy_price,
            amount=amount,
            fee=fee,
            trade_date=as_of,
            reason="signal_action",
        )
        self._notify_fill(account, trade, "added", notify)
        return "added"

    def _reduce_position(
        self,
        account,
        signal: DecisionSignalRecord,
        as_of: date,
        fraction: float,
        notify: bool = True,
    ) -> str:
        code = signal.stock_code
        position = self.paper_repo.get_open_position(account.id, code)
        if position is None:
            return _NO_POSITION

        market = (
            getattr(position, "market", None)
            or get_market_for_stock(code)
            or signal.market
        )

        # A 股 T+1：当日买入的股份当日不可卖。卖出信号可能来自同日的另一轮分析/
        # 回填重放，真实券商必然拒单，模拟盘也不能造出 T+0 成交。
        # 港股/美股是 T+0 市场，同日卖出是合法成交，不能套用 A 股规则。
        # （收盘估值侧的当日止损/止盈已由 `_valuate` 的 `is_entry_day` 跳过。）
        if market == "cn" and position.entry_date is not None and position.entry_date == as_of:
            return _T_PLUS_ONE

        # 卖出与买入使用同一套行情可用性口径：拿不到当日 bar 就留给后续
        # 自动交易/回填重试，而不是用上一次估值价“凭空”成交。
        sell_price = self._close_price(code, as_of)
        if not sell_price or sell_price <= 0:
            return _DATA_UNAVAILABLE
        sell_price = self._apply_slippage(sell_price, "sell")

        quantity = float(position.quantity or 0) * fraction
        quantity = self._round_lot(quantity, market=market)
        if quantity <= 0:
            return _LOT_TOO_SMALL

        amount = sell_price * quantity
        fee = self._fee_for(amount, "sell", market)
        realized_fields = self._accumulated_realized_fields(position, quantity, amount, fee)

        remaining = float(position.quantity or 0) - quantity
        if remaining <= 0:
            self.paper_repo.close_position(
                account.id,
                code,
                {
                    "current_price": sell_price,
                    "market_value": sell_price * quantity,
                    **realized_fields,
                },
            )
            side = "sell"
            disposition = "closed"
        else:
            self.paper_repo.upsert_position(
                account.id,
                code,
                {
                    "quantity": remaining,
                    "current_price": sell_price,
                    "market_value": sell_price * remaining,
                    **realized_fields,
                },
            )
            side = "sell"
            disposition = "reduced"

        self._apply_cash(account, amount - fee)
        trade = self.paper_repo.add_trade(
            account.id,
            signal_id=signal.id,
            stock_code=code,
            stock_name=signal.stock_name,
            side=side,
            quantity=quantity,
            price=sell_price,
            amount=amount,
            fee=fee,
            trade_date=as_of,
            reason="signal_action",
        )
        self._notify_fill(account, trade, disposition, notify)
        return disposition

    # ------------------------------------------------------------------
    # Daily valuation & exits
    # ------------------------------------------------------------------
    def _valuate(self, account, as_of: date, notify: bool = True) -> Dict[str, Any]:
        """Mark-to-market open positions, trigger stop-loss/take-profit, snapshot."""
        positions = self.paper_repo.list_open_positions(account.id)
        missing: List[str] = []
        for position in positions:
            bar_date = self._position_bar_date(position, as_of)
            bar = self._bar_for(position.stock_code, bar_date)
            if bar is None:
                # 不用上一次的 market_value 顶替：那会把几天前的旧价写进当天快照，
                # 净值曲线看起来正常，实际是历史残值。本次不落快照，交给下一轮重试。
                missing.append(position.stock_code)
                logger.warning(
                    "paper: 无 %s 在 %s 的行情 bar，本次不写入估值快照",
                    position.stock_code,
                    bar_date,
                )
                continue
            close = bar.get("close")
            if close is None or close <= 0:
                continue

            # A position opened today is valued at today's close but does not also
            # check today's low/high for a stop-loss / take-profit exit: entry uses
            # the day's high, so checking the same day's range would systematically
            # stop out freshly opened positions on wide-range days.
            is_entry_day = position.entry_date is not None and position.entry_date == as_of
            if is_entry_day:
                self.paper_repo.upsert_position(
                    account.id,
                    position.stock_code,
                    {
                        "current_price": close,
                        "market_value": close * float(position.quantity or 0),
                    },
                )
                continue

            exit_price, exit_reason = self._daily_exit(position, bar)
            if exit_price is not None:
                self._close_by_exit(account, position, exit_price, as_of, exit_reason, notify=notify)
                continue

            self.paper_repo.upsert_position(
                account.id,
                position.stock_code,
                {
                    "current_price": close,
                    "market_value": close * float(position.quantity or 0),
                },
            )

        if missing:
            payload = self._snapshot_payload(account, as_of)
            payload.update({
                "status": _DATA_UNAVAILABLE,
                "missing_symbols": missing,
                "snapshot_written": False,
            })
            return payload

        payload = self._record_snapshot(account, as_of)
        payload.update({
            "status": "ok",
            "missing_symbols": [],
            "snapshot_written": True,
        })
        return payload

    def _position_bar_date(self, position, as_of: date) -> date:
        """Latest completed session for this position's market, capped at ``as_of``.

        ``as_of`` may be "today" for a market that is still open (e.g. a CN
        signal valued while the US session is running). Pricing that position on
        its previous completed session is the latest real close; asking for an
        ``as_of`` bar that does not exist yet would either miss or reuse a stale
        value. For a historical ``as_of`` the cap keeps the replay free of
        look-ahead.
        """
        market = getattr(position, "market", None) or get_market_for_stock(
            getattr(position, "stock_code", "") or ""
        )
        try:
            latest = get_effective_trading_date(market)
        except Exception:  # pragma: no cover - calendar failure; keep the requested date
            return as_of
        return min(as_of, latest)

    def _daily_exit(self, position, bar: Dict[str, float]) -> Tuple[Optional[float], str]:
        """Return (exit_price, reason) if today's bar triggers stop-loss or take-profit.

        A daily bar only says both levels were touched, not which came first. The
        open is the one ordering signal the bar does carry: an open at/below the
        stop gives the stop away at the bell, and an open at/above the target
        reaches the target first. Only a bar that opens *between* the two levels
        leaves the order genuinely unknown, and that residue is booked as
        `ambiguous_stop_loss` on the stop — pessimistically, so the simulated
        result never depends on the assumption that the good outcome came first.
        """
        low = bar.get("low")
        high = bar.get("high")
        stop_loss = position.stop_loss
        take_profit = position.target_price

        stop_hit = stop_loss is not None and low is not None and low <= stop_loss
        tp_hit = take_profit is not None and high is not None and high >= take_profit

        if stop_hit and tp_hit:
            open_price = bar.get("open")
            if open_price is not None and open_price > 0:
                open_price = float(open_price)
                if open_price <= float(stop_loss):
                    return self._exit_fill(stop_loss, bar, below=True), "stop_loss"
                if open_price >= float(take_profit):
                    return self._exit_fill(take_profit, bar, below=False), "take_profit"
            return self._exit_fill(stop_loss, bar, below=True), "ambiguous_stop_loss"
        if stop_hit:
            return self._exit_fill(stop_loss, bar, below=True), "stop_loss"
        if tp_hit:
            return self._exit_fill(take_profit, bar, below=False), "take_profit"
        return None, ""

    @staticmethod
    def _exit_fill(trigger: float, bar: Dict[str, float], below: bool) -> float:
        """Fill price for a triggered stop-loss / take-profit, gap-adjusted.

        A bar that opens beyond the trigger fills at the open — the level was
        already gone when the session started — while an intraday touch fills at
        the trigger itself. ``below`` marks a downside trigger. Booking the
        trigger price unconditionally overstated take-profits on gap-up opens and
        understated stop-losses on gap-down opens.
        """
        open_price = bar.get("open")
        if open_price is None or open_price <= 0:
            return float(trigger)
        open_price = float(open_price)
        return min(float(trigger), open_price) if below else max(float(trigger), open_price)

    def _close_by_exit(
        self, account, position, exit_price: float, as_of: date, reason: str, notify: bool = True
    ):
        quantity = float(position.quantity or 0)
        exit_price = self._apply_slippage(exit_price, "sell")
        market = getattr(position, "market", None)
        amount = exit_price * quantity
        fee = self._fee_for(amount, "sell", market)
        realized_fields = self._accumulated_realized_fields(position, quantity, amount, fee)
        self._apply_cash(account, amount - fee)
        self.paper_repo.close_position(
            account.id,
            position.stock_code,
            {
                "current_price": exit_price,
                "market_value": exit_price * quantity,
                **realized_fields,
            },
        )
        trade = self.paper_repo.add_trade(
            account.id,
            signal_id=position.open_signal_id,
            stock_code=position.stock_code,
            stock_name=position.stock_name,
            side="sell",
            quantity=quantity,
            price=exit_price,
            amount=amount,
            fee=fee,
            trade_date=as_of,
            reason=reason,
        )
        self._notify_fill(account, trade, "closed", notify)
        logger.info(
            "paper: closed %s %s @ %.2f (%s)", position.stock_code, quantity, exit_price, reason
        )

    def _snapshot_payload(self, account, as_of: date) -> Dict[str, Any]:
        # Re-read open positions *after* the marking/exit loop above. The records
        # fetched at the start of `_valuate` are stale by then: upsert_position /
        # close_position write to the database, not to those objects. Summing them
        # priced every snapshot on the previous mark, and on an exit day it added
        # a position that no longer exists on top of the cash it was sold for.
        positions = self.paper_repo.list_open_positions(account.id)
        market_value = sum(float(p.market_value or 0) for p in positions)
        cash = float(account.cash or 0)
        net_value = cash + market_value
        return_pct = (
            (net_value / account.initial_capital - 1.0) * 100 if account.initial_capital else 0.0
        )
        return {
            "account_id": account.id,
            "trade_date": as_of.isoformat(),
            "cash": round(cash, 4),
            "market_value": round(market_value, 4),
            "net_value": round(net_value, 4),
            "return_pct": round(return_pct, 4),
        }

    def _record_snapshot(self, account, as_of: date) -> Dict[str, Any]:
        payload = self._snapshot_payload(account, as_of)
        self.paper_repo.add_snapshot(
            account.id,
            as_of,
            payload["cash"],
            payload["market_value"],
            payload["net_value"],
            payload["return_pct"],
        )
        return payload

    def _account_payload(self, account) -> Dict[str, Any]:
        return {
            "account_id": account.id,
            "name": account.name,
            "initial_capital": float(account.initial_capital or 0),
            "cash": float(account.cash or 0),
            "status": account.status,
            "snapshot": self.get_snapshot(account.id),
        }

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------
    def _fee_for(self, amount: float, side: str, market: Optional[str]) -> float:
        """Commission + statutory fees charged on a fill of ``amount``.

        Rounding to 分 mirrors how brokers bill: each order's fee is a cent-level
        amount, so an unrounded total would leave cash off by fractions of a
        cent and make the trade log impossible to reconcile.
        """
        if not self.fee_enabled or amount <= 0:
            return 0.0
        market_key = market or "cn"
        profile = _MARKET_FEE_PROFILE.get(market_key, _MARKET_FEE_PROFILE["cn"])
        # A 股最低佣金可由 PAPER_MIN_COMMISSION 覆盖（不少券商免 5 元）；港/美各自的
        # 模板值不动。
        min_commission = self.min_commission if market_key == "cn" else float(profile["min_commission"])
        fee = max(amount * self.commission_rate, min_commission)
        if side == "sell" or not profile["stamp_duty_sell_only"]:
            fee += amount * float(profile["stamp_duty_rate"])
        fee += amount * float(profile["transfer_fee_rate"])
        return round(fee, 2)

    def _apply_slippage(self, price: float, side: str) -> float:
        """Move a fill price against the order by ``slippage_bps``.

        A buy pays up and a sell gives up, so the simulated fill is never
        better than the level the plan assumed.
        """
        if self.slippage_bps <= 0 or price <= 0:
            return float(price)
        drift = float(price) * self.slippage_bps / 10000.0
        return float(price) + drift if side == "buy" else float(price) - drift

    def _spendable_cash(self, available_cash: float, market: Optional[str]) -> float:
        """Cash that can be spent on a fill once the fee it will incur is reserved.

        The fee is charged on top of the fill amount, so spending the whole cash
        balance would overdraw the account by the fee.
        """
        if not self.fee_enabled:
            return available_cash
        profile = _MARKET_FEE_PROFILE.get(market or "", _MARKET_FEE_PROFILE["cn"])
        # Upper bound on the fee rate; over-reserving by a sell-only 印花税 on a
        # buy is a few 万分之 that the order sizing can absorb, and never negative.
        max_rate = (
            self.commission_rate
            + float(profile["stamp_duty_rate"])
            + float(profile["transfer_fee_rate"])
        )
        return available_cash / (1.0 + max_rate) if max_rate > 0 else available_cash

    def _net_value(self, account) -> float:
        positions = self.paper_repo.list_open_positions(account.id)
        market_value = sum(float(p.market_value or 0) for p in positions)
        return float(account.cash or 0) + market_value

    def _in_stop_loss_cooldown(self, account_id: int, stock_code: str, as_of: date) -> bool:
        last_stop_date = self.paper_repo.latest_stop_loss_date(account_id, stock_code)
        if last_stop_date is None:
            return False
        days_since = (as_of - last_stop_date).days
        return 0 <= days_since < self.stop_loss_cooldown_days

    def _apply_cash(self, account, delta: float):
        new_cash = float(account.cash or 0) + delta
        self.paper_repo.update_account(account.id, {"cash": new_cash})
        account.cash = new_cash

    @staticmethod
    def _signal_trade_date(signal: DecisionSignalRecord) -> date:
        """Resolve the session the signal's order can actually be worked on.

        ``created_at`` is stored UTC-naive (``utc_naive_now``), so it is
        converted to the stock's market timezone before picking a session: a
        signal produced after that market's close, or on a non-trading day, has
        no bar of its own and must roll to the next session. Fills are priced
        against a daily bar, so booking them on the timestamp date filled plans
        on days the market was shut.
        """
        created = getattr(signal, "created_at", None)
        if not isinstance(created, datetime):
            return created if isinstance(created, date) else date.today()

        market = getattr(signal, "market", None) or get_market_for_stock(
            getattr(signal, "stock_code", "") or ""
        )
        aware = created if created.tzinfo is not None else created.replace(tzinfo=timezone.utc)
        return resolve_fill_session(market, aware)

    @staticmethod
    def _lot_size(market: Optional[str]) -> int:
        """Board lot (整手) size per market.

        A 股 (cn) 和港股 (hk) 按整手交易，取常见默认 100 股；港股的整手随个股而异
        （100/500/1000…），这里用 100 作为保守近似。美股 (us) 无整手限制（可零股），
        按 1 股逐股买入。其他市场同样按 1 股处理。
        """
        if market in ("cn", "hk"):
            return 100
        return 1

    @staticmethod
    def _buy_quantity(target_value: float, price: float, market: Optional[str]) -> float:
        quantity = int(target_value / price) if price > 0 else 0
        lot = PaperService._lot_size(market)
        if lot > 1:
            quantity = int(quantity / lot) * lot
        return max(quantity, 0)

    @staticmethod
    def _round_lot(quantity: float, market: Optional[str]) -> float:
        lot = PaperService._lot_size(market)
        if lot > 1:
            return max(int(quantity / lot) * lot, 0)
        return quantity

    @staticmethod
    def _fill_price_basis(signal: DecisionSignalRecord) -> str:
        """Pick the executable price for a market-order signal.

        A signal created after the close (or on a non-trading day) rolls to the
        next session; its first executable price is that session's open, not its
        close. Filling at the close would book the trade a full session later
        than the order could have been worked, which is what let fills drift
        3-5% away from the screening price. Signals created on the fill session
        itself (pre-open or intraday) keep the conservative close fill: the open
        may already have printed before the signal existed.
        """
        created = getattr(signal, "created_at", None)
        if not isinstance(created, datetime):
            return "close"
        market = getattr(signal, "market", None) or get_market_for_stock(
            getattr(signal, "stock_code", "") or ""
        )
        aware = created if created.tzinfo is not None else created.replace(tzinfo=timezone.utc)
        try:
            fill_session = resolve_fill_session(market, aware)
            created_session = get_market_now(market, current_time=aware).date()
        except Exception:  # pragma: no cover - calendar failures keep old behavior
            return "close"
        return "open" if fill_session > created_session else "close"

    @staticmethod
    def _entry_fill_price(
        signal: DecisionSignalRecord,
        bar: Dict[str, float],
        price_basis: str = "close",
    ) -> Tuple[str, Optional[float]]:
        """Resolve the limit-order fill for a buy/add inside ``bar``.

        ``entry_high`` is the top of the plan's intended buy range, so the order
        is a limit at that price: it only fills when the session actually traded
        down to it, and then it fills at the session open (already inside the
        range) or at the limit itself. A session whose low stays above the limit
        never fills — the previous behaviour booked the limit price anyway, which
        filled plans the market never reached.

        Without a planned range the order is treated as a market order. It fills
        at the session open when the signal was produced after the prior close
        (``price_basis == "open"``) and at the session close otherwise.

        Returns ``(_FILLED, price)``, ``(_NO_FILL, None)`` when the range never
        reached the limit, or ``(_FILL_UNAVAILABLE, None)`` when the bar lacks the
        open/low needed to decide — a partial bar must not be read as a fill.
        """
        entry_high = signal.entry_high
        if not entry_high or float(entry_high) <= 0:
            if price_basis == "open":
                open_price = bar.get("open")
                if open_price is not None and open_price > 0:
                    return _FILLED, float(open_price)
            close = bar.get("close")
            if close is None or close <= 0:
                return _FILL_UNAVAILABLE, None
            return _FILLED, float(close)

        limit = float(entry_high)
        low = bar.get("low")
        if low is None:
            return _FILL_UNAVAILABLE, None
        if float(low) > limit:
            return _NO_FILL, None

        open_price = bar.get("open")
        if open_price is None or open_price <= 0:
            return _FILLED, limit
        return _FILLED, min(float(open_price), limit)

    @classmethod
    def _fill_keeps_plan_valid(cls, signal: DecisionSignalRecord, fill_price: float) -> bool:
        """True while the fill still leaves the planned stop room to work.

        The stop was derived from the signal bar, so a later fill can land at or
        inside its 1% band. Treat that as an invalidated plan: the position
        would stop out immediately instead of expressing the intended risk.
        """
        stop_loss = cls._optional_positive_float(getattr(signal, "stop_loss", None))
        if stop_loss is None:
            return True
        if fill_price <= stop_loss:
            return False
        return (fill_price - stop_loss) / fill_price >= _MIN_STOP_DISTANCE_PCT

    @classmethod
    def _planned_exit_levels(
        cls, signal: DecisionSignalRecord, fill_price: float
    ) -> Tuple[Optional[float], Optional[float]]:
        """Resolve stop/target for a newly opened position.

        Screening signals carry their bracket as percentages, so the levels are
        recomputed from the actual fill. Report signals keep their absolute
        levels: their risk distance is part of the analysis contract and there is
        no reference price to rescale against.
        """
        metadata: Dict[str, Any] = {}
        raw_metadata = getattr(signal, "metadata_json", None)
        if raw_metadata:
            try:
                parsed = json.loads(raw_metadata)
            except (TypeError, ValueError):
                parsed = None
            if isinstance(parsed, dict):
                metadata = parsed
        stop_loss = cls._optional_positive_float(getattr(signal, "stop_loss", None))
        target_price = cls._optional_positive_float(getattr(signal, "target_price", None))
        stop_pct = cls._optional_unit_float(metadata.get("stop_loss_pct"))
        target_pct = cls._optional_unit_float(metadata.get("take_profit_pct"))
        if (
            (stop_pct is None or target_pct is None)
            and cls._is_legacy_screening_signal(signal, metadata)
        ):
            # 百分比字段上线前生成的选股信号只带锚在 screening_price 上的绝对
            # 止损/止盈；补默认 5%/10% 后仍按实际成交价重算，避免成交漂移把
            # 风险距离压到 1% 或出现止损位于买入价上方。
            stop_pct = stop_pct if stop_pct is not None else _SCREENING_STOP_LOSS_PCT
            target_pct = (
                target_pct if target_pct is not None else _SCREENING_TAKE_PROFIT_PCT
            )
        if stop_pct is not None and stop_pct > 0:
            stop_loss = round(fill_price * (1 - stop_pct), 2)
        if target_pct is not None and target_pct > 0:
            target_price = round(fill_price * (1 + target_pct), 2)
        return stop_loss, target_price

    @staticmethod
    def _is_legacy_screening_signal(
        signal: DecisionSignalRecord, metadata: Dict[str, Any]
    ) -> bool:
        if metadata.get("screening_price") is not None or metadata.get("screening_run_id"):
            return True
        return (
            str(getattr(signal, "trigger_source", "") or "").strip().lower() == "screening"
            or str(getattr(signal, "source_agent", "") or "").strip().lower() == "screening"
        )

    def _close_price(self, code: str, as_of: date) -> Optional[float]:
        bar = self._bar_for(code, as_of)
        return bar.get("close") if bar else None

    def _bar_for(self, code: str, as_of: date) -> Optional[Dict[str, float]]:
        bars = self._load_bars(code, as_of)
        return bars.get(as_of)

    def _load_bars(self, code: str, as_of: date) -> Dict[date, Dict[str, float]]:
        """Load (and cache) daily bars for a stock, covering as_of through today.

        The shared cache keys by stock and stores the loaded window
        ``(start, latest_bar, bars)``, where ``latest_bar`` is the newest date
        actually present in ``bars``. A request inside the window is served from
        cache; one asking earlier (a deep backfill replay) or later (a session
        whose bar has not been loaded yet) reloads a wider window. LRU eviction
        bounds memory.
        """

        end = date.today()
        with _BAR_CACHE_LOCK:
            entry = _BAR_CACHE.pop(code, None)
            if entry is not None:
                start, cached_end, bars = entry
                if start <= as_of <= cached_end:
                    _BAR_CACHE[code] = entry  # re-insert as most-recently-used
                    return bars

        start = as_of - timedelta(days=DEFAULT_LOOKBACK_DAYS)
        bars = self._bars_from_rows(self.db.get_data_range(code, start, end))
        # 本地存量只覆盖到 as_of 之前时补一次日线：模拟盘只按 stock_daily 定价，
        # 只看过选股、从没跑过分析的股票库里一条日线都没有，其买入信号会永远
        # data_unavailable。取数不放在 _BAR_CACHE_LOCK 里 —— 数据源慢（pytdx 连不上
        # 时单个源就要 25–30s），持锁出网会把并发估值和接口请求一起堵住。
        if as_of not in bars and self._should_fill_bars(code, as_of, bars):
            if self._fill_missing_bars(code, as_of, end):
                bars = self._bars_from_rows(self.db.get_data_range(code, start, end))

        # Only cache a non-empty window. An empty (no price yet) result must not
        # be cached: a retryable signal waits for bars that may arrive later (e.g.
        # after a data fetch), and a fresh instance re-querying must see them.
        if bars:
            # 上界记 bars 里真实存在的最新日期，而不是查询用的 ``end``（今天）：
            # 盘中当天 bar 还没入库时，用 ``end`` 会把「没取到当天」缓存成
            # 「已覆盖当天」，之后同一进程里每次请求当天 bar 都命中并返回 None
            # ——当天止损/止盈不判定、快照按上一交易日市值落库且调度器视为
            # 「该日已算」不再重试，用户点刷新（force=True）也救不回来。
            with _BAR_CACHE_LOCK:
                _BAR_CACHE[code] = (start, max(bars), bars)
                # Bound memory: evict the least-recently-used entry on overflow.
                while len(_BAR_CACHE) > _BAR_CACHE_MAX_ENTRIES:
                    _BAR_CACHE.pop(next(iter(_BAR_CACHE)))
        return bars

    @staticmethod
    def _bars_from_rows(rows) -> Dict[date, Dict[str, float]]:
        bars: Dict[date, Dict[str, float]] = {}
        for row in rows:
            d = getattr(row, "date", None)
            if isinstance(d, datetime):
                d = d.date()
            if d is None:
                continue
            bars[d] = {
                "open": getattr(row, "open", None),
                "high": getattr(row, "high", None),
                "low": getattr(row, "low", None),
                "close": getattr(row, "close", None),
            }
        return bars

    @staticmethod
    def _bar_fill_enabled() -> bool:
        """Whether a missing local bar may be fetched from the data sources."""
        return (os.getenv("PAPER_BAR_FILL_ENABLED", "true") or "true").strip().lower() not in {
            "0",
            "false",
            "no",
            "off",
        }

    def _should_fill_bars(self, code: str, as_of: date, bars: Dict[date, Dict[str, float]]) -> bool:
        """Decide whether a missing bar for ``as_of`` is worth one network fetch."""
        if not self._bar_fill_enabled():
            return False
        if (date.today() - as_of).days > _BAR_FILL_MAX_AGE_DAYS:
            # 深度回放交给 /paper/backfill，别在这里逐 bar 出网。
            return False
        if bars and max(bars) >= as_of:
            # 库里已有 as_of 当天或更新的 bar：缺的这一天多半是非交易日，补也补不到。
            return False
        with _BAR_CACHE_LOCK:
            last_attempt = _BAR_FILL_ATTEMPTS.get(code)
        return last_attempt is None or (time.monotonic() - last_attempt) >= _BAR_FILL_COOLDOWN_SECONDS

    def _fill_missing_bars(self, code: str, as_of: date, end: date) -> bool:
        """Fetch bars around ``as_of`` from the data-source chain and persist them.

        取数在守护线程里跑并只等 ``_BAR_FILL_TIMEOUT_SECONDS``：数据源链会退到很慢的
        兜底（实测 YfinanceFetcher 单次挂过 322s），而这条路径是同步的（点「自动交易」、
        盘后估值），持账户锁等几分钟会连带堵住其它账户操作、并超过前端 axios 30s 超时。
        超时就不写库，信号保持 ``data_unavailable``，下一轮再试；后台线程会把这次取数
        跑完（非必需，但也不白撞）。

        自动交易设有整轮预算时，这里只等到轮次截止时间：预算用完就不再发起补数，
        避免一只票把整轮拖出前端超时。
        """
        timeout_seconds = _BAR_FILL_TIMEOUT_SECONDS
        deadline = _FILL_DEADLINE.get()
        if deadline is not None:
            timeout_seconds = min(timeout_seconds, deadline - time.monotonic())
        if timeout_seconds <= 0:
            # 不占用 5 分钟冷却：本轮只是没排上，下一轮应立刻可以重试。
            self._remember_fill_error(code, _UNAVAILABLE_FILL_TIMEOUT)
            return False

        with _BAR_CACHE_LOCK:
            if len(_BAR_FILL_ATTEMPTS) > _BAR_FILL_ATTEMPTS_MAX_ENTRIES:
                _BAR_FILL_ATTEMPTS.clear()
            _BAR_FILL_ATTEMPTS[code] = time.monotonic()

        fetch_start = as_of - timedelta(days=_BAR_FILL_WINDOW_DAYS)
        if fetch_start > end:
            return False

        outcome: Dict[str, Any] = {}

        def _worker() -> None:
            try:
                from data_provider.base import DataFetcherManager

                df, source = DataFetcherManager().get_daily_data(
                    stock_code=code,
                    start_date=fetch_start.strftime("%Y-%m-%d"),
                    end_date=end.strftime("%Y-%m-%d"),
                    days=_BAR_FILL_WINDOW_DAYS + 5,
                )
            except Exception as exc:  # noqa: BLE001 - a price fetch must not break the paper run
                outcome["error"] = f"{type(exc).__name__}: {exc}"
                outcome["reason"] = _UNAVAILABLE_FILL_FAILED
                return
            if df is None or getattr(df, "empty", True):
                outcome["error"] = "empty result"
                outcome["reason"] = _UNAVAILABLE_FILL_FAILED
                return
            try:
                saved = self.db.save_daily_data(df, code=code, data_source=source or "Unknown")
            except Exception as exc:  # noqa: BLE001 - same as above
                outcome["error"] = f"save failed: {type(exc).__name__}: {exc}"
                outcome["reason"] = _UNAVAILABLE_SAVE_FAILED
                return
            logger.info(f"[paper] 已补全日线 {code} {fetch_start}~{end}: {len(df)} 行(save={saved}, source={source})")
            outcome["ok"] = True

        worker = threading.Thread(target=_worker, name=f"paper-bar-fill-{code}", daemon=True)
        worker.start()
        worker.join(timeout_seconds)
        if worker.is_alive():
            logger.warning(
                f"[paper] 补全日线超时 {code} {fetch_start}~{end}（>{timeout_seconds:.1f}s），"
                "本次不成交，等待后续重试"
            )
            self._remember_fill_error(code, _UNAVAILABLE_FILL_TIMEOUT)
            return False
        if outcome.get("error"):
            logger.warning(f"[paper] 补全日线失败 {code} {fetch_start}~{end}: {outcome['error']}")
            self._remember_fill_error(code, str(outcome.get("reason") or _UNAVAILABLE_FILL_FAILED))
            return False
        if not outcome.get("ok"):
            self._remember_fill_error(code, _UNAVAILABLE_FILL_FAILED)
            return False
        with _BAR_CACHE_LOCK:
            _BAR_FILL_LAST_ERROR.pop(code, None)
        return True

    @staticmethod
    def _remember_fill_error(code: str, reason: str) -> None:
        with _BAR_CACHE_LOCK:
            if len(_BAR_FILL_LAST_ERROR) > _BAR_FILL_ATTEMPTS_MAX_ENTRIES:
                _BAR_FILL_LAST_ERROR.clear()
            _BAR_FILL_LAST_ERROR[code] = reason

    def _unavailable_reason(self, code: str, as_of: date) -> str:
        """Why ``code`` has no bar for ``as_of`` — as a stable, user-facing code.

        同一个 `data_unavailable` 可能是“等到下一轮就好”也可能是“数据源都挂了 / 配置
        把补数关了”，不区分就只能抓日志猜。
        """
        market = get_market_for_stock(code) or "cn"
        if as_of.weekday() >= 5 or not is_market_open(market, as_of):
            return _UNAVAILABLE_NON_TRADING_DAY
        with _BAR_CACHE_LOCK:
            reason = _BAR_FILL_LAST_ERROR.get(code)
        if reason:
            return reason
        if not self._bar_fill_enabled():
            return _UNAVAILABLE_FILL_DISABLED
        return _UNAVAILABLE_NO_LOCAL_BAR

    def _signals_in_range(self, from_date: date, to_date: date) -> List[DecisionSignalRecord]:
        """Fetch *all* signals in the date range, paginating past the repo's page cap."""
        from_dt = datetime.combine(from_date, datetime.min.time())
        to_dt = datetime.combine(to_date, datetime.max.time())
        rows: List[DecisionSignalRecord] = []
        page = 1
        page_size = 100
        while True:
            batch, _ = self.decision_repo.list(
                created_from=from_dt,
                created_to=to_dt,
                page=page,
                page_size=page_size,
            )
            rows.extend(batch)
            # The repo caps page_size at 100; a short page means we've reached the end.
            if len(batch) < page_size:
                break
            page += 1
        rows.sort(key=lambda s: (s.created_at or datetime.min))
        return rows
