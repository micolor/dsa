# -*- coding: utf-8 -*-
"""Runtime scheduler service for long-lived API/Web/Desktop processes."""

from __future__ import annotations

import logging
import os
import threading
import _thread
from datetime import date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo
from types import SimpleNamespace
from typing import Any, Callable, Dict, List, Optional, Set

from src.config import Config, get_config
from src.core.trading_calendar import get_effective_trading_date, is_market_open
from src.scheduler import Scheduler, normalize_schedule_times

logger = logging.getLogger(__name__)
CLI_SCHEDULER_OWNER_ENV = "DSA_CLI_SCHEDULER_OWNS_SCHEDULE"
RUNTIME_SCHEDULER_FORCE_ENABLED_ENV = "DSA_RUNTIME_SCHEDULER_FORCE_ENABLED"
RUNTIME_SCHEDULER_RUN_IMMEDIATELY_ENV = "DSA_RUNTIME_SCHEDULER_RUN_IMMEDIATELY"
RUNTIME_SCHEDULER_SUPPRESS_START_ENV = "DSA_RUNTIME_SCHEDULER_SUPPRESS_START"
RUNTIME_SCHEDULER_ARGS_ENV = "DSA_RUNTIME_SCHEDULER_ARGS"
_RUNTIME_ANALYSIS_LOCK = threading.Lock()
_PAPER_AUTO_TRADE_TZ = ZoneInfo("Asia/Shanghai")
# Process-local guard so the 30-minute tick runs the daily pass once. A restart
# may run it again; PaperService.process_signal is idempotent per signal.
_paper_auto_trade_last_date: Optional[date] = None

# Bounded retry for a scheduled analysis run that failed outright (e.g. an LLM
# key that was briefly down). Prevents a single failure silently dropping the
# whole day's report with no follow-up.
MAX_SCHEDULED_RETRIES = 3
RETRY_DELAY_SECONDS = 300  # 5 min

# Process-local handle for read-only consumers (e.g. agent tools).  Only the
# API lifespan publishes an instance; CLI processes leave it as ``None``.
_runtime_scheduler_service: Optional["RuntimeSchedulerService"] = None


def set_runtime_scheduler_service(service: Optional["RuntimeSchedulerService"]) -> None:
    """Publish the process-local scheduler instance for read-only consumers."""
    global _runtime_scheduler_service
    _runtime_scheduler_service = service


def get_runtime_scheduler_service() -> Optional["RuntimeSchedulerService"]:
    """Return the running scheduler instance, or None outside the API process."""
    return _runtime_scheduler_service


def _analysis_lock_path_from_config(config: Any) -> str:
    """Cross-process lock file anchored next to the shared SQLite DB."""
    try:
        db_path = Path(getattr(config, "database_path", "./data/stock_analysis.db"))
        return str(db_path) + ".analysis.lock"
    except Exception:  # pragma: no cover - defensive fallback
        return "./data/stock_analysis.db.analysis.lock"


class CrossProcessAnalysisLock:
    """Non-blocking cross-process mutual exclusion for the daily analysis run.

    The process-local ``_RUNTIME_ANALYSIS_LOCK`` only coordinates threads inside
    one process; the CLI ``--schedule`` path and the API runtime scheduler (or
    several uvicorn workers) can otherwise run the same day's analysis
    concurrently and emit duplicate reports/notifications. An ``fcntl`` file
    lock shared through the on-disk lock file coordinates all of them.
    """

    def __init__(self, lock_path: str):
        self._lock_path = lock_path
        self._fd: Optional[int] = None

    def acquire(self) -> bool:
        try:
            import fcntl
        except ImportError:  # pragma: no cover - non-POSIX (Windows)
            # 没有 fcntl 时这里确实拿不到任何锁：本类不做进程内兜底，调用方
            # （``_run_scheduled_analysis_with_lock`` / ``_run_analysis_locked``）
            # 也没有额外持有 ``_RUNTIME_ANALYSIS_LOCK``。所以只能如实降级并留痕，
            # 不能假装互斥已生效——返回 False 会让 Windows 上排程整体停摆，代价更大。
            logger.warning(
                "fcntl unavailable on this platform; cross-process analysis lock "
                "is NOT enforced (%s)",
                self._lock_path,
            )
            return True
        parent = os.path.dirname(self._lock_path) or "."
        fd: Optional[int] = None
        try:
            os.makedirs(parent, exist_ok=True)
            fd = os.open(self._lock_path, os.O_CREAT | os.O_RDWR, 0o644)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            # flock 失败（锁被别人持有）时 fd 已经打开；不关掉就会随每次
            # 抢锁失败泄漏一个文件描述符。self._fd 只在成功时才赋值，
            # release() 兜不住这个分支。
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:  # pragma: no cover - best-effort close
                    pass
            return False
        self._fd = fd
        return True

    def release(self) -> None:
        if self._fd is None:
            return
        try:
            import fcntl

            fcntl.flock(self._fd, fcntl.LOCK_UN)
        except Exception:  # pragma: no cover - best-effort unlock
            pass
        try:
            os.close(self._fd)
        except OSError:  # pragma: no cover - best-effort close
            pass
        self._fd = None
SCHEDULE_ARGS_OVERRIDE_KEYS = {
    "no_notify",
    "no_market_review",
    "dry_run",
    "force_run",
    "single_notify",
    "no_context_snapshot",
    "workers",
    "portfolio",
}


def run_with_global_analysis_lock(
    task_runner: Callable[[Config, Any, Optional[List[str]]], Any],
    config: Config,
    args: Any,
    stock_codes: Optional[List[str]] = None,
    *,
    blocking: bool = True,
) -> bool:
    """Execute a task while holding the shared runtime analysis lock."""
    if not _RUNTIME_ANALYSIS_LOCK.acquire(blocking=blocking):
        return False
    try:
        task_runner(config, args, stock_codes)
    finally:
        _RUNTIME_ANALYSIS_LOCK.release()
    return True


def run_full_analysis_cross_process(
    config: Config,
    args: Any,
    stock_codes: Optional[List[str]] = None,
) -> Any:
    """Run the full analysis guarded by the cross-process file lock.

    The CLI ``--schedule`` path calls this instead of ``run_full_analysis``
    directly, so it shares mutual exclusion with the API runtime scheduler
    (which runs in a separate process under uvicorn). Returns ``False`` when
    another process already holds the lock; otherwise returns the underlying
    ``run_full_analysis`` result.
    """
    from main import run_full_analysis

    lock = CrossProcessAnalysisLock(_analysis_lock_path_from_config(config))
    if not lock.acquire():
        logger.warning("Cross-process analysis lock busy; skipping scheduled run")
        return False
    try:
        return run_full_analysis(config, args, stock_codes)
    finally:
        lock.release()


def _agent_event_monitor_interval_seconds(config: Config) -> int:
    """Return the validated Event Monitor polling interval in seconds."""
    interval_minutes = getattr(config, "agent_event_monitor_interval_minutes", 5)
    try:
        interval_minutes = max(1, int(interval_minutes))
    except (TypeError, ValueError):  # pragma: no cover - defensive branch
        logger.warning(
            "Invalid AGENT_EVENT_MONITOR_INTERVAL_MINUTES=%r; use fallback 5",
            interval_minutes,
        )
        interval_minutes = 5
    return interval_minutes * 60


def build_agent_event_monitor_background_tasks(
    config: Config,
    *,
    config_provider: Callable[[], Config],
) -> List[Dict[str, Any]]:
    """Build scheduler background tasks used by the runtime scheduler."""
    if not getattr(config, "agent_event_monitor_enabled", False):
        return []

    from src.services.alert_worker import AlertWorker

    interval_seconds = _agent_event_monitor_interval_seconds(config)
    try:
        alert_worker = AlertWorker(config_provider=config_provider)
    except Exception as exc:  # pragma: no cover - defensive branch
        logger.warning("Failed to initialize AlertWorker for event monitor: %s", exc)
        return []

    def event_monitor_task() -> None:
        stats = alert_worker.run_once()
        triggered_count = stats.get("triggered", 0)
        if triggered_count:
            logger.info("[EventMonitor] triggered %d alert(s)", triggered_count)

    return [{
        "task": event_monitor_task,
        "interval_seconds": interval_seconds,
        "run_immediately": True,
        "name": "agent_event_monitor",
    }]


class RuntimeSchedulerService:
    """Manage scheduled analysis inside the current API/Web/Desktop process."""

    def __init__(
        self,
        *,
        config_provider: Callable[[], Config] = get_config,
        task_runner: Optional[Callable[[Config, Any, Optional[List[str]]], Any]] = None,
        owns_schedule: Optional[bool] = None,
        force_enabled: bool = False,
        run_immediately_in_background: bool = False,
        background_tasks_provider: Optional[Callable[[Config], List[Dict[str, Any]]]] = None,
        schedule_args_overrides: Optional[Dict[str, Any]] = None,
        alert_sender: Optional[Callable[[str], bool]] = None,
    ) -> None:
        self._config_provider = config_provider
        self._task_runner = task_runner
        if owns_schedule is None:
            owns_schedule = os.getenv(CLI_SCHEDULER_OWNER_ENV, "").strip().lower() not in {
                "1",
                "true",
                "yes",
                "on",
            }
        self._owns_schedule = owns_schedule
        self._force_enabled = force_enabled
        self._run_immediately_in_background = run_immediately_in_background
        self._background_tasks_provider = background_tasks_provider
        self._schedule_args_overrides = {
            key: value
            for key, value in (schedule_args_overrides or {}).items()
            if key in SCHEDULE_ARGS_OVERRIDE_KEYS
        }
        self._background_task_cache: Dict[str, Dict[str, Any]] = {}
        self._background_task_registered_names: Set[str] = set()
        self._lock = threading.RLock()
        self._run_lock = _RUNTIME_ANALYSIS_LOCK
        self._scheduler: Optional[Scheduler] = None
        self._thread: Optional[threading.Thread] = None
        self._enabled = False
        self._last_run_at: Optional[str] = None
        self._last_success_at: Optional[str] = None
        # 补跑至多递归一层：嵌套的那次运行结束后再判一次缺口，缺口的基准应当是
        # 「上一次成功」。没有这个闸门时，一个异常配置或将来改动就可能把它变成
        # 无限递归（每一层都成功、都满足判据）。
        self._backfill_in_progress = False
        self._last_error: Optional[str] = None
        self._last_failed_at: Optional[str] = None
        self._consecutive_failures: int = 0
        self._last_skipped_at: Optional[str] = None
        self._last_skip_reason: Optional[str] = None
        self._last_failure_alert_date: Optional[str] = None
        if alert_sender is None:
            def _default_alert(content: str) -> bool:
                from src.services.system_alert import send_system_alert

                return send_system_alert(
                    content,
                    dedup_key=f"analysis-failure:{datetime.now().date().isoformat()}",
                )

            alert_sender = _default_alert
        self._alert_sender = alert_sender

    def _make_schedule_args(self) -> SimpleNamespace:
        defaults = {
            "schedule": True,
            "no_run_immediately": True,
            "no_notify": False,
            "no_market_review": False,
            "dry_run": False,
            "force_run": False,
            "single_notify": False,
            "no_context_snapshot": False,
            "market_review": False,
            "serve": False,
            "serve_only": True,
            "stocks": None,
            "portfolio": None,
            "workers": None,
        }
        defaults.update(self._schedule_args_overrides)
        return SimpleNamespace(**defaults)

    def _reload_config(self) -> Config:
        from main import _reload_runtime_config

        return _reload_runtime_config()

    def _record_analysis_busy_skip(self) -> None:
        self._last_skipped_at = datetime.now().isoformat()
        self._last_skip_reason = "analysis_already_running"
        logger.warning("Runtime scheduler skipped run: analysis already running")

    def _record_cross_process_busy_skip(self) -> None:
        self._last_skipped_at = datetime.now().isoformat()
        self._last_skip_reason = "analysis_running_elsewhere"
        logger.warning("Runtime scheduler skipped run: analysis running in another process")

    def _analysis_lock_path(self, config: Config) -> str:
        return _analysis_lock_path_from_config(config)

    def _run_analysis_locked(self, stock_codes: Optional[List[str]]) -> None:
        try:
            config = self._reload_config()
            runner = self._task_runner
            if runner is None:
                from main import run_scheduled_analysis

                runner = run_scheduled_analysis
            xp_lock = CrossProcessAnalysisLock(self._analysis_lock_path(config))
            if not xp_lock.acquire():
                self._record_cross_process_busy_skip()
                return
            try:
                self._last_run_at = datetime.now().isoformat()
                result = runner(config, self._make_schedule_args(), stock_codes)
            finally:
                xp_lock.release()
            if result is False:
                raise RuntimeError("runtime scheduled analysis reported failure")
            # 先把「上一次成功时间」取出来：下面这行会立刻把它覆盖成 now，
            # 而补跑判据要的正是「距离上次成功过了多久」。
            previous_success_at = self._last_success_at
            self._last_success_at = datetime.now().isoformat()
            self._last_error = None
            self._last_failed_at = None
            self._consecutive_failures = 0
            self._last_failure_alert_date = None
            self._maybe_trigger_backfill(stock_codes, previous_success_at)
        except Exception as exc:  # noqa: BLE001 - scheduled runs must not kill API process.
            self._last_error = str(exc)
            self._last_failed_at = datetime.now().isoformat()
            self._consecutive_failures += 1
            logger.exception("Runtime scheduled analysis failed: %s", exc)
            self._send_failure_alert("analyze")
            self._schedule_retry_if_needed()

    def _maybe_trigger_backfill(
        self,
        stock_codes: Optional[List[str]],
        previous_success_at: Optional[str] = None,
    ) -> None:
        """缺口基准是「上一次成功时间」，由调用方在覆盖它之前取出并传入。

        ``_run_analysis_locked`` 的成功分支在调本方法之前就会把
        ``self._last_success_at`` 写成本次成功时间，因此在这里读实例字段算出的
        gap 恒为 0 或 ±1，判据 ``gap > max_days``（默认 1）永远不成立，补跑形同
        虚设。``previous_success_at`` 为 None 时回落到实例字段，兼容直接调用。
        """
        try:
            config = self._reload_config()
            if not getattr(config, "runtime_backfill_enabled", True):
                return
            last_success_iso = previous_success_at or self._last_success_at
            if not last_success_iso:
                return
            gap = self._trading_day_gap_since(last_success_iso)
            # 负数配置会让判据在 gap=0 时也成立并把补跑递归下去，这里夹到非负。
            max_days = max(0, int(getattr(config, "runtime_backfill_max_days", 1) or 0))
            if gap is not None and gap > max_days and not self._backfill_in_progress:
                logger.info("检测到跨发行日缺口（gap=%d），触发一次自动补跑", gap)
                # 直接在已持有 _run_lock 的成功分支内重跑：必须走 _run_analysis_locked，走 _run_analysis_once 会因 _run_lock 非重入而死路
                self._backfill_in_progress = True
                try:
                    self._run_analysis_locked(stock_codes)
                finally:
                    self._backfill_in_progress = False
        except Exception:  # noqa: BLE001 - backfill is best-effort; never break a successful run
            logger.warning("自动补跑检查异常（已忽略）", exc_info=True)

    def _trading_day_gap_since(self, last_success_iso: str) -> Optional[int]:
        try:
            last_date = datetime.fromisoformat(last_success_iso).date()
        except (ValueError, TypeError):
            return None
        try:
            eff_date = get_effective_trading_date(market=None)  # 模块级导入（mock 目标 src.services.runtime_scheduler.get_effective_trading_date）
            return (eff_date - last_date).days
        except Exception:  # noqa: BLE001 - calendar unavailable -> no backfill guess
            return None

    def _send_failure_alert(self, source: str) -> None:
        today = datetime.now().date().isoformat()
        if self._last_failure_alert_date == today:
            return  # 当日已告警，抑制重复
        self._last_failure_alert_date = today
        message = (
            f"⚠️ 每日股票分析失败（连续 {self._consecutive_failures} 次）\n"
            f"最近一次失败时间：{self._last_failed_at}\n"
            f"最近一次成功时间：{self._last_success_at or '无'}\n"
            f"失败原因：{self._last_error or '未知'}"
        )
        try:
            self._alert_sender(message)
        except Exception:  # noqa: BLE001 - alert must never break the scheduler
            logger.warning("分析失败告警发送异常（已忽略）", exc_info=True)

    def _schedule_retry_if_needed(self) -> None:
        if self._consecutive_failures >= MAX_SCHEDULED_RETRIES:
            logger.warning(
                "Runtime scheduled analysis failed %d consecutive times; no more retries",
                self._consecutive_failures,
            )
            self._send_failure_alert("exhausted")
            return
        retry_num = self._consecutive_failures

        def _retry() -> None:
            # Skip if a newer run already succeeded or changed the failure count.
            if self._consecutive_failures != retry_num:
                return
            logger.warning(
                "Retrying runtime scheduled analysis (attempt %d/%d)",
                retry_num,
                MAX_SCHEDULED_RETRIES,
            )
            self._run_analysis_once(None)

        timer = threading.Timer(RETRY_DELAY_SECONDS, _retry)
        timer.daemon = True
        timer.start()

    def _run_analysis_once(self, stock_codes: Optional[List[str]] = None) -> bool:
        if not self._run_lock.acquire(blocking=False):
            self._record_analysis_busy_skip()
            return False
        try:
            self._run_analysis_locked(stock_codes)
        finally:
            self._run_lock.release()
        return True

    def _dispatch_analysis_task(self) -> None:
        """Run the daily analysis off the scheduler loop.

        ``schedule.run_pending()`` invokes callbacks synchronously on the
        scheduler thread, so a multi-minute analysis also stops the periodic
        ``_run_background_tasks()`` tick. User scheduled tasks only accept a
        ±120s window, so a blocked tick can make them miss the slot entirely.
        ``_run_analysis_once`` already takes a non-blocking lock, which keeps a
        manual trigger and this dispatch from running concurrently.
        """
        self._run_in_background_thread(self._run_analysis_once)

    def _current_times(self) -> List[str]:
        config = self._config_provider()
        return normalize_schedule_times(
            getattr(config, "schedule_times", None),
            fallback_time=getattr(config, "schedule_time", "18:00"),
        )

    def _is_schedule_enabled(self, config: Config) -> bool:
        return self._force_enabled or bool(getattr(config, "schedule_enabled", False))

    def _current_background_tasks(self, config: Config) -> List[Dict[str, Any]]:
        if self._background_tasks_provider is not None:
            return self._background_tasks_provider(config)
        tasks = list(self._current_agent_event_monitor_background_tasks(config))
        tasks.extend(self._current_proactive_brief_background_tasks(config))
        tasks.extend(self._current_event_analysis_background_tasks(config))
        tasks.extend(self._current_weekly_review_background_tasks(config))
        tasks.extend(self._current_opportunity_scan_background_tasks(config))
        tasks.extend(self._current_proactive_retention_background_tasks(config))
        tasks.extend(self._current_data_refresh_background_tasks(config))
        tasks.extend(self._current_user_scheduled_tasks(config))
        tasks.extend(self._current_paper_valuation_background_tasks(config))
        tasks.extend(self._current_paper_auto_trade_background_tasks(config))
        tasks.extend(self._current_signal_outcome_background_tasks(config))
        tasks.extend(self._current_fund_nav_review_background_tasks(config))
        tasks.extend(self._current_fund_nav_restore_background_tasks(config))
        return tasks

    def _current_paper_valuation_background_tasks(self, config: Config) -> List[Dict[str, Any]]:
        name = "paper_daily_valuation"
        if not getattr(config, "paper_trading_enabled", False):
            self._background_task_cache.pop(name, None)
            self._background_task_registered_names.discard(name)
            return []

        cached = self._background_task_cache.get(name)
        if cached is None:
            from src.services.paper_service import PaperService

            interval_seconds = 1800  # 30 min; run_daily_valuation is idempotent per day

            def paper_valuation_task() -> None:
                try:
                    service = PaperService()
                    account = service.get_or_create_account()
                    account_id = account["account_id"]
                    # Only value a day once its market has closed (daily bar
                    # finalized). Skip cheaply when the latest finalized date has
                    # already been snapshotted, so daytime/night wakeups no-op.
                    resolved = service.resolve_valuation_date(service.paper_repo.get_account(account_id))
                    if resolved <= (service.latest_snapshot_date(account_id) or date.min):
                        return
                    service.run_daily_valuation(account_id, as_of_date=resolved)
                except Exception as exc:  # pragma: no cover - defensive branch
                    logger.warning("paper daily valuation failed: %s", exc)

            cached = {"task": paper_valuation_task, "interval_seconds": interval_seconds}
            self._background_task_cache[name] = cached

        run_immediately = name not in self._background_task_registered_names
        self._background_task_registered_names.add(name)
        return [{
            "task": cached["task"],
            "interval_seconds": int(cached["interval_seconds"]),
            "run_immediately": run_immediately,
            "name": name,
        }]

    def _current_paper_auto_trade_background_tasks(self, config: Config) -> List[Dict[str, Any]]:
        name = "paper_auto_trade"
        if not (
            getattr(config, "paper_trading_enabled", False)
            and getattr(config, "paper_auto_trade_enabled", False)
        ):
            self._background_task_cache.pop(name, None)
            self._background_task_registered_names.discard(name)
            return []

        cached = self._background_task_cache.get(name)
        if cached is None:
            from src.services.paper_service import PaperService

            interval_seconds = 1800

            def paper_auto_trade_task() -> None:
                global _paper_auto_trade_last_date
                now = datetime.now(_PAPER_AUTO_TRADE_TZ)
                try:
                    # Use "is today a trading day", not "the latest finalized
                    # session": before the close the latter is yesterday, which
                    # would silently defer an early configured time to after close.
                    if not is_market_open("cn", now.date()):
                        return
                    current_config = get_config()
                    configured = str(
                        getattr(current_config, "paper_auto_trade_time", "16:30") or "16:30"
                    )
                    try:
                        target = datetime.strptime(configured, "%H:%M").time()
                    except ValueError:
                        target = datetime.strptime("16:30", "%H:%M").time()
                    if now.time() < target:
                        return
                    if _paper_auto_trade_last_date == now.date():
                        return
                    service = PaperService()
                    account = service.get_or_create_account()
                    result = service.auto_trade_once(
                        account_id=account["account_id"],
                        lookback_days=int(
                            getattr(current_config, "paper_auto_trade_lookback_days", 7) or 7
                        ),
                    )
                    # Do not mark the day done while any fill is still waiting
                    # for data or the pass ran out of its time budget; the next
                    # 30-minute tick retries it.
                    if (
                        result.get("unavailable", 0) == 0
                        and result.get("deferred", 0) == 0
                        and result.get("errors", 0) == 0
                    ):
                        _paper_auto_trade_last_date = now.date()
                    logger.info(
                        "paper auto trade: account=%s seen=%s processed=%s unavailable=%s deferred=%s",
                        result.get("account_id"),
                        result.get("signals_seen"),
                        result.get("processed"),
                        result.get("unavailable"),
                        result.get("deferred"),
                    )
                except Exception as exc:  # pragma: no cover - defensive branch
                    logger.warning("paper auto trade failed: %s", exc)

            cached = {"task": paper_auto_trade_task, "interval_seconds": interval_seconds}
            self._background_task_cache[name] = cached

        run_immediately = name not in self._background_task_registered_names
        self._background_task_registered_names.add(name)
        return [{
            "task": cached["task"],
            "interval_seconds": int(cached["interval_seconds"]),
            "run_immediately": run_immediately,
            "name": name,
        }]

    def _current_signal_outcome_background_tasks(self, config: Config) -> List[Dict[str, Any]]:
        name = "signal_outcome_evaluation"
        if not getattr(config, "signal_outcome_auto_eval_enabled", True):
            self._background_task_cache.pop(name, None)
            self._background_task_registered_names.discard(name)
            return []

        cached = self._background_task_cache.get(name)
        if cached is None:
            interval_seconds = 1800  # 30 min; run_outcomes is idempotent per outcome key

            def signal_outcome_task() -> None:
                from src.services.skill_opinion_outcome_service import (
                    SkillOpinionOutcomeService,
                )
                from src.services.decision_signal_outcome_service import (
                    DecisionSignalOutcomeService,
                )

                try:
                    SkillOpinionOutcomeService().run_outcomes()
                except Exception as exc:  # pragma: no cover - defensive branch
                    logger.warning("skill opinion outcome evaluation failed: %s", exc)
                try:
                    DecisionSignalOutcomeService(
                        fetch_missing_benchmark=True,
                    ).run_outcomes()
                except Exception as exc:  # pragma: no cover - defensive branch
                    logger.warning("decision signal outcome evaluation failed: %s", exc)

            cached = {"task": signal_outcome_task, "interval_seconds": interval_seconds}
            self._background_task_cache[name] = cached

        run_immediately = name not in self._background_task_registered_names
        self._background_task_registered_names.add(name)
        return [{
            "task": cached["task"],
            "interval_seconds": int(cached["interval_seconds"]),
            "run_immediately": run_immediately,
            "name": name,
        }]

    def _current_fund_nav_review_background_tasks(self, config: Config) -> List[Dict[str, Any]]:
        name = "fund_nav_review_evaluation"
        if not getattr(config, "fund_nav_review_auto_eval_enabled", True):
            self._background_task_cache.pop(name, None)
            self._background_task_registered_names.discard(name)
            return []

        cached = self._background_task_cache.get(name)
        if cached is None:
            interval_seconds = 21600  # 6h; due dates are daily and runs are idempotent

            def fund_nav_review_task() -> None:
                from src.services.fund_nav_review_service import FundNavReviewService

                try:
                    FundNavReviewService().run_reviews(limit=100)
                except Exception as exc:  # pragma: no cover - defensive branch
                    logger.warning("fund nav review evaluation failed: %s", exc)

            cached = {"task": fund_nav_review_task, "interval_seconds": interval_seconds}
            self._background_task_cache[name] = cached

        run_immediately = name not in self._background_task_registered_names
        self._background_task_registered_names.add(name)
        return [{
            "task": cached["task"],
            "interval_seconds": int(cached["interval_seconds"]),
            "run_immediately": run_immediately,
            "name": name,
        }]

    def _current_fund_nav_restore_background_tasks(self, config: Config) -> List[Dict[str, Any]]:
        name = "fund_nav_review_restore_backfill"
        if not getattr(config, "fund_nav_review_auto_restore_enabled", False):
            self._background_task_cache.pop(name, None)
            self._background_task_registered_names.discard(name)
            return []

        cached = self._background_task_cache.get(name)
        if cached is None:
            interval_seconds = 86400  # daily; each run is idempotent and bounded

            def fund_nav_restore_task() -> None:
                from src.services.fund_nav_review_service import (
                    MAX_ROWS_PER_RUN,
                    FundNavReviewService,
                )

                try:
                    FundNavReviewService().backfill_restored_metrics(
                        dry_run=False,
                        limit=MAX_ROWS_PER_RUN,
                    )
                except Exception as exc:  # pragma: no cover - defensive branch
                    logger.warning("fund nav review restore backfill failed: %s", exc)

            cached = {"task": fund_nav_restore_task, "interval_seconds": interval_seconds}
            self._background_task_cache[name] = cached

        run_immediately = name not in self._background_task_registered_names
        self._background_task_registered_names.add(name)
        return [{
            "task": cached["task"],
            "interval_seconds": int(cached["interval_seconds"]),
            "run_immediately": run_immediately,
            "name": name,
        }]

    def _current_proactive_brief_background_tasks(self, config: Config) -> List[Dict[str, Any]]:
        name = "proactive_daily_brief"
        if not getattr(config, "agent_proactive_brief_enabled", False):
            self._background_task_cache.pop(name, None)
            self._background_task_registered_names.discard(name)
            return []

        cached = self._background_task_cache.get(name)
        if cached is None:
            from src.services.proactive_brief_service import ProactiveBriefService

            def proactive_brief_task() -> None:
                try:
                    service = ProactiveBriefService(self._reload_config())
                    result = service.run_due()
                    if result is not None and not result.skipped:
                        logger.info(
                            "[ProactiveBrief] generated slot=%s",
                            result.brief.slot if result.brief is not None else "",
                        )
                except Exception as exc:  # pragma: no cover - defensive branch
                    logger.warning("[ProactiveBrief] background task failed: %s", exc, exc_info=True)

            cached = {"task": proactive_brief_task, "interval_seconds": 300}
            self._background_task_cache[name] = cached

        run_immediately = name not in self._background_task_registered_names
        self._background_task_registered_names.add(name)
        return [{
            "task": cached["task"],
            "interval_seconds": int(cached["interval_seconds"]),
            "run_immediately": run_immediately,
            "name": name,
        }]

    def _current_event_analysis_background_tasks(self, config: Config) -> List[Dict[str, Any]]:
        name = "event_driven_agent"
        if not getattr(config, "agent_event_analysis_enabled", False):
            self._background_task_cache.pop(name, None)
            self._background_task_registered_names.discard(name)
            return []

        cached = self._background_task_cache.get(name)
        if cached is None:
            from src.services.event_analysis_service import EventAnalysisService

            def event_analysis_task() -> None:
                try:
                    service = EventAnalysisService(self._reload_config())
                    results = service.run_once()
                    if results:
                        logger.info("[EventAnalysis] generated %d event analysis result(s)", len(results))
                except Exception as exc:  # pragma: no cover - defensive branch
                    logger.warning("[EventAnalysis] background task failed: %s", exc, exc_info=True)

            cached = {"task": event_analysis_task}
            self._background_task_cache[name] = cached

        interval_minutes = int(getattr(config, "agent_event_analysis_interval_minutes", 10) or 10)
        interval_seconds = max(60, interval_minutes * 60)
        self._background_task_registered_names.add(name)
        return [{
            "task": cached["task"],
            "interval_seconds": interval_seconds,
            # Wait one interval instead of firing an LLM call during startup.
            "run_immediately": False,
            "name": name,
        }]

    def _current_weekly_review_background_tasks(self, config: Config) -> List[Dict[str, Any]]:
        name = "weekly_review"
        if not getattr(config, "agent_weekly_review_enabled", False):
            self._background_task_cache.pop(name, None)
            self._background_task_registered_names.discard(name)
            return []

        cached = self._background_task_cache.get(name)
        if cached is None:
            from src.services.weekly_review_service import WeeklyReviewService

            def weekly_review_task() -> None:
                try:
                    service = WeeklyReviewService(self._reload_config())
                    review = service.run_due()
                    if review is not None:
                        logger.info("[WeeklyReview] generated %s", review.week_key)
                except Exception as exc:  # pragma: no cover - defensive branch
                    logger.warning("[WeeklyReview] background task failed: %s", exc, exc_info=True)

            cached = {"task": weekly_review_task}
            self._background_task_cache[name] = cached

        self._background_task_registered_names.add(name)
        return [{
            "task": cached["task"],
            "interval_seconds": 300,
            "run_immediately": False,
            "name": name,
        }]

    def _current_opportunity_scan_background_tasks(self, config: Config) -> List[Dict[str, Any]]:
        name = "opportunity_scan"
        if not getattr(config, "agent_opportunity_scan_enabled", False):
            self._background_task_cache.pop(name, None)
            self._background_task_registered_names.discard(name)
            return []

        cached = self._background_task_cache.get(name)
        if cached is None:
            from src.services.opportunity_scan_service import OpportunityScanService

            def opportunity_scan_task() -> None:
                try:
                    service = OpportunityScanService(self._reload_config())
                    scan = service.run_due()
                    if scan is not None:
                        logger.info("[OpportunityScan] generated %s", scan.generated_at)
                except Exception as exc:  # pragma: no cover - defensive branch
                    logger.warning("[OpportunityScan] background task failed: %s", exc, exc_info=True)

            cached = {"task": opportunity_scan_task}
            self._background_task_cache[name] = cached

        self._background_task_registered_names.add(name)
        return [{
            "task": cached["task"],
            "interval_seconds": 300,
            "run_immediately": False,
            "name": name,
        }]

    def _current_proactive_retention_background_tasks(self, config: Config) -> List[Dict[str, Any]]:
        name = "proactive_retention"
        days = int(getattr(config, "agent_proactive_retention_days", 90) or 0)
        if days <= 0:
            self._background_task_cache.pop(name, None)
            self._background_task_registered_names.discard(name)
            return []

        cached = self._background_task_cache.get(name)
        if cached is None:
            from src.storage import DatabaseManager
            from datetime import datetime, timedelta

            def retention_task() -> None:
                try:
                    cutoff = datetime.now() - timedelta(days=days)
                    stats = DatabaseManager.get_instance().prune_proactive_records(cutoff)
                    logger.info("[ProactiveRetention] pruned %s", stats)
                except Exception as exc:  # pragma: no cover - defensive branch
                    logger.warning("[ProactiveRetention] failed: %s", exc, exc_info=True)

            cached = {"task": retention_task}
            self._background_task_cache[name] = cached

        self._background_task_registered_names.add(name)
        return [{
            "task": cached["task"],
            "interval_seconds": 86400,
            "run_immediately": False,
            "name": name,
        }]

    def _current_data_refresh_background_tasks(self, config: Config) -> List[Dict[str, Any]]:
        name = "proactive_data_refresh"
        if not getattr(config, "agent_data_refresh_enabled", False):
            self._background_task_cache.pop(name, None)
            self._background_task_registered_names.discard(name)
            return []

        cached = self._background_task_cache.get(name)
        if cached is None:
            from src.services.proactive_data_refresh_service import ProactiveDataRefreshService

            def data_refresh_task() -> None:
                try:
                    result = ProactiveDataRefreshService(self._reload_config()).run_due()
                    if result and result.get("status") == "ok":
                        logger.info(
                            "[DataRefresh] candidates=%s hotspots=%s",
                            result.get("candidates"),
                            result.get("hotspots"),
                        )
                except Exception as exc:  # pragma: no cover - defensive branch
                    logger.warning("[DataRefresh] background task failed: %s", exc, exc_info=True)

            cached = {"task": data_refresh_task}
            self._background_task_cache[name] = cached

        self._background_task_registered_names.add(name)
        return [{
            "task": cached["task"],
            "interval_seconds": 300,
            "run_immediately": False,
            "name": name,
        }]

    def _current_user_scheduled_tasks(self, config: Config) -> List[Dict[str, Any]]:
        """Poll user-defined calendar tasks once a minute.

        ``getattr`` defaults to False so partial test configs stay unchanged;
        the real ``Config`` defaults to True.
        """
        name = "user_scheduled_tasks"
        if not getattr(config, "scheduled_tasks_enabled", False):
            self._background_task_cache.pop(name, None)
            self._background_task_registered_names.discard(name)
            return []

        cached = self._background_task_cache.get(name)
        if cached is None:
            from src.services.scheduled_task_service import ScheduledTaskService

            def scheduled_tasks_task() -> None:
                try:
                    ScheduledTaskService(self._reload_config()).run_due()
                except Exception as exc:  # pragma: no cover - defensive branch
                    logger.warning("[ScheduledTasks] background task failed: %s", exc, exc_info=True)

            cached = {"task": scheduled_tasks_task}
            self._background_task_cache[name] = cached

        run_immediately = name not in self._background_task_registered_names
        self._background_task_registered_names.add(name)
        return [{
            "task": cached["task"],
            "interval_seconds": 60,
            "run_immediately": run_immediately,
            "name": name,
        }]

    def _current_agent_event_monitor_background_tasks(self, config: Config) -> List[Dict[str, Any]]:
        name = "agent_event_monitor"
        if not getattr(config, "agent_event_monitor_enabled", False):
            self._background_task_cache.pop(name, None)
            self._background_task_registered_names.discard(name)
            return []

        cached = self._background_task_cache.get(name)
        if cached is None:
            entries = build_agent_event_monitor_background_tasks(
                config,
                config_provider=self._reload_config,
            )
            if not entries:
                self._background_task_cache.pop(name, None)
                self._background_task_registered_names.discard(name)
                return []
            cached = dict(entries[0])
            cached["name"] = name
            self._background_task_cache[name] = cached
            interval_seconds = int(cached["interval_seconds"])
        else:
            interval_seconds = _agent_event_monitor_interval_seconds(config)

        run_immediately = (
            bool(cached.get("run_immediately", False))
            and name not in self._background_task_registered_names
        )
        self._background_task_registered_names.add(name)
        return [{
            "task": cached["task"],
            "interval_seconds": interval_seconds,
            "run_immediately": run_immediately,
            "name": name,
        }]

    @staticmethod
    def _run_in_background_thread(target: Callable[[], None]) -> None:
        """Run a callback in a background thread without blocking startup."""
        try:
            _thread.start_new_thread(target, ())
            return
        except Exception:
            # Best-effort fallback for environments where the low-level thread API
            # is unavailable or restricted.
            thread = threading.Thread(target=target, daemon=True)
            thread.start()

    def start(self, *, run_immediately: bool = False) -> None:
        with self._lock:
            if not self._owns_schedule:
                self.stop()
                return
            config = self._config_provider()
            if not self._is_schedule_enabled(config):
                self.stop()
                return
            background_tasks = self._current_background_tasks(config)
            self.stop()
            times = normalize_schedule_times(
                getattr(config, "schedule_times", None),
                fallback_time=getattr(config, "schedule_time", "18:00"),
            )
            scheduler = Scheduler(
                schedule_time=getattr(config, "schedule_time", "18:00"),
                schedule_times=times,
                schedule_times_provider=self._current_times,
                register_signals=False,
            )
            if run_immediately and self._run_immediately_in_background:
                scheduler.set_daily_task(self._dispatch_analysis_task, run_immediately=False)
            else:
                scheduler.set_daily_task(self._dispatch_analysis_task, run_immediately=run_immediately)
            for entry in background_tasks:
                scheduler.add_background_task(
                    entry["task"],
                    interval_seconds=entry["interval_seconds"],
                    run_immediately=entry.get("run_immediately", False),
                    name=entry.get("name"),
                )
            if run_immediately and self._run_immediately_in_background:
                self._run_in_background_thread(self._run_analysis_once)
            thread = threading.Thread(
                target=scheduler.run,
                daemon=True,
                name="runtime-scheduler",
            )
            self._scheduler = scheduler
            self._thread = thread
            self._enabled = True
            thread.start()

    def stop(self) -> None:
        scheduler = self._scheduler
        if scheduler is not None:
            scheduler.stop()
        self._scheduler = None
        self._thread = None
        self._enabled = False

    def reconcile_from_config(
        self,
        *,
        run_immediately: bool = False,
        clear_enabled_override: bool = False,
    ) -> None:
        if clear_enabled_override:
            self._force_enabled = False
        if not self._owns_schedule:
            self.stop()
            return
        config = self._config_provider()
        if self._is_schedule_enabled(config):
            self.start(run_immediately=run_immediately)
        else:
            self.stop()

    def run_now(self) -> Dict[str, Any]:
        if not self._run_lock.acquire(blocking=False):
            self._record_analysis_busy_skip()
            return {
                "accepted": False,
                "running": True,
                "reason": "analysis_already_running",
            }

        def run_and_release() -> None:
            try:
                self._run_analysis_locked(None)
            finally:
                self._run_lock.release()

        worker = threading.Thread(
            target=run_and_release,
            daemon=True,
            name="runtime-scheduler-run-now",
        )
        try:
            worker.start()
        except Exception:
            self._run_lock.release()
            raise
        return {"accepted": True, "running": True}

    def status(self) -> Dict[str, Any]:
        scheduler = self._scheduler
        jobs = scheduler.schedule.get_jobs() if scheduler is not None else []
        next_run = None
        if jobs:
            next_run = min(job.next_run for job in jobs).isoformat()
        if scheduler is not None:
            schedule_times = list(getattr(scheduler, "schedule_times", []))
        else:
            try:
                schedule_times = self._current_times()
            except Exception:  # pragma: no cover - defensive status fallback
                schedule_times = []
        running = self._run_lock.locked()
        return {
            "enabled": self._enabled,
            "running": running,
            "schedule_times": schedule_times,
            "next_run_at": next_run,
            "last_run_at": self._last_run_at,
            "last_success_at": self._last_success_at,
            "last_error": self._last_error,
            "last_failed_at": self._last_failed_at,
            "consecutive_failures": self._consecutive_failures,
            "last_skipped_at": self._last_skipped_at,
            "last_skip_reason": self._last_skip_reason,
        }
