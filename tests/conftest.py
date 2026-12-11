# -*- coding: utf-8 -*-
"""Pytest compatibility hooks."""

from __future__ import annotations

import asyncio
import concurrent.futures
import os
import time
import threading
from collections.abc import Awaitable, Callable
from contextvars import copy_context
from functools import wraps
from typing import Any, TypeVar
from warnings import warn

import anyio.to_thread
import fastapi.testclient
import httpx
import pytest
import starlette.testclient
from anyio._backends import _asyncio

# 测试进程不该读开发机的 ``.env``。``litellm`` 在 import 期会执行
# ``if os.getenv("LITELLM_MODE", "DEV") == "DEV": dotenv.load_dotenv(...)``
# （litellm/__init__.py:26-27），把仓库 ``.env`` 里的键灌进 ``os.environ``——包括
# ``LITELLM_FALLBACK_MODELS``，于是 ``SystemConfigService.validate`` 这类读环境的
# 测试开始依赖开发机而不是依赖代码。
#
# 这行必须早于任何测试模块 import litellm：``load_dotenv`` 只发生在**第一次** import。
# 本文件（rootdir conftest）在收集测试模块之前执行，所以放在模块体里就够早。
# ``setdefault`` 是为了尊重外部显式设置的值（CI 或开发者自己设的 LITELLM_MODE）。
# 判据是"不等于 DEV"（litellm 只比较 ``== "DEV"``），PROD 只是取一个明确非 DEV 的值。
os.environ.setdefault("LITELLM_MODE", "PROD")

# 同理：第一次 import litellm 时它会去 GitHub 拉 ``model_prices_and_context_window.json``
# （httpx, timeout=5，litellm/litellm_core_utils/get_model_cost_map.py），这在测试里是
# 一次不受欢迎的外网访问——``-m "not network"`` 的会话一样会发出去，而且抓得到抓不到、
# 快慢多少都随本机网络与代理变化。litellm 自己为此提供了开关（模块 docstring："This can be
# disabled by setting the LITELLM_LOCAL_MODEL_COST_MAP ... to True"），打开后直接用包内
# 自带的本地备份：测试进程不再出网，结果也不再随网络变化。
#
# 注意它去掉的是**网络这个变量**，不是"慢"这个变量：光是 import litellm 本身就要 ~5s
# （本机实测 4.9~5.6s，已用本地 cost map；远端抓取成功时更慢）。``tests/test_provider_cache.py``
# 里那个起子进程的用例给子进程的预算只有 15s，对负载仍然敏感——全量跑偶发超时属既有 flake，
# 这一行没有根治它，只是去掉了"网络抖动"这个放大器。
os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")

# 模拟盘在本地缺 bar 时会通过 DataFetcherManager 出网补日线（PAPER_BAR_FILL_ENABLED）。
# 测试进程默认关掉：任何「今天的 bar 还没入库」用例（例如 bar 缓存重载回归）都会
# 因此去连 akshare/pytdx，把不稳定的外网延迟塞进断言里。需要验证补数逻辑的用例
# 自己在用例内打开这个开关，并注入假的 DataFetcherManager。
os.environ.setdefault("PAPER_BAR_FILL_ENABLED", "false")


@pytest.fixture(scope="session", autouse=True)
def _isolate_default_database(tmp_path_factory):
    """Point the *default* database at a throwaway file for the whole session.

    ``DatabaseManager.get_instance()`` falls back to the configured
    ``DATABASE_PATH`` (``data/stock_analysis.db``) when a test resets the
    singleton and never supplies a URL. Several tests do exactly that to
    exercise paths that deliberately swallow DB errors — e.g.
    ``persist_llm_usage`` is documented as "fire-and-forget, never raises", so
    ``test_persist_usage_never_raises`` resets the singleton and calls it with
    no DB configured. The write then lands in the developer's **real** database:
    a single run of ``tests/test_agent_executor.py`` added 81 stub rows
    (``model='openai'``, ``total_tokens=10``) to ``llm_usage``, and those rows
    are what ``/usage`` rendered as real call statistics.

    Tests that configure their own database (their own ``DATABASE_PATH`` in
    ``setUp``, ``patch.dict(os.environ, ...)``, or an explicit ``db_url``) are
    unaffected — this only replaces the *default* that unconfigured instances
    would otherwise resolve to the repo tree.
    """
    db_path = tmp_path_factory.mktemp("default-db") / "stock_analysis.db"
    saved = os.environ.get("DATABASE_PATH")
    os.environ["DATABASE_PATH"] = str(db_path)
    yield
    if saved is None:
        os.environ.pop("DATABASE_PATH", None)
    else:
        os.environ["DATABASE_PATH"] = saved


@pytest.fixture(autouse=True)
def _isolate_os_environ():
    """Snapshot and restore ``os.environ`` around every test.

    ``src.config.setup_env()`` loads the repo's real ``./.env`` into the process
    environment via ``load_dotenv(..., override=...)`` (src/config.py:843) and never
    undoes it. Any test that exercises that path leaks keys from the developer's
    real ``.env`` (e.g. ``LITELLM_FALLBACK_MODELS=deepseek/...``, proxy settings)
    into every later test, making suites order-dependent. Restoring the snapshot
    after each test keeps each test hermetic regardless of what earlier tests ran.
    """
    saved = os.environ.copy()
    yield
    os.environ.clear()
    os.environ.update(saved)


@pytest.fixture(autouse=True)
def _reset_portfolio_cache():
    """Clear the in-memory portfolio snapshot / price-history caches between tests."""
    from src.services import portfolio_cache

    portfolio_cache.clear()
    try:
        # DataFetcherManager shares stock-name/fundamental caches across
        # instances now; clear them so a lookup cached by one test cannot make
        # a later test skip its mocked network call.
        from data_provider.base import DataFetcherManager

        DataFetcherManager.reset_shared_lookup_caches_for_tests()
        DataFetcherManager.clear_symbol_failure_cache_for_tests()
        DataFetcherManager.clear_daily_reconciliation_cache_for_tests()
    except Exception:
        pass
    try:
        from src.services.portfolio_service import clear_quote_refresh_state_for_tests

        clear_quote_refresh_state_for_tests()
    except Exception:
        pass
    try:
        from api.v1.endpoints.history import clear_stock_bar_cache_for_tests

        clear_stock_bar_cache_for_tests()
    except Exception:
        pass
    try:
        from api.v1.endpoints import portfolio as portfolio_endpoints

        portfolio_endpoints._PRICE_HISTORY_CACHE.clear()
        portfolio_endpoints._PRICE_HISTORY_REFRESHING.clear()
    except Exception:
        pass
    try:
        # 板块归属查询的失败冷却是进程级共享状态（每个 /risk 请求都会新建 service），
        # 不清会跨测试污染：前一个用例失败过的代码在冷却期内会直接跳过查询，
        # 让后一个 mock 了板块来源的用例拿到 UNCLASSIFIED。
        from src.services.portfolio_risk_service import PortfolioRiskService

        PortfolioRiskService.clear_sector_lookup_cooldown_for_tests()
    except Exception:
        pass


T = TypeVar("T")

_original_call_soon_threadsafe = asyncio.BaseEventLoop.call_soon_threadsafe


async def _shutdown_default_executor_inline(
    self: asyncio.BaseEventLoop,
    timeout: float | None = None,
) -> None:
    """Avoid lost wakeups while asyncio.run() tears down test-only executors."""
    del timeout
    executor = getattr(self, "_default_executor", None)
    if executor is None:
        return
    self._executor_shutdown_called = True
    self._default_executor = None
    executor.shutdown(wait=True)


def _call_soon_threadsafe_with_extra_wakeup(
    self: asyncio.BaseEventLoop,
    callback,
    *args,
    context=None,
):
    """Wake the selector again for sandboxed test runs where the first wake is lost."""
    handle = _original_call_soon_threadsafe(self, callback, *args, context=context)
    write_to_self = getattr(self, "_write_to_self", None)
    if callable(write_to_self):
        write_to_self()
        threading.Timer(0.001, write_to_self).start()
    return handle


asyncio.BaseEventLoop.call_soon_threadsafe = _call_soon_threadsafe_with_extra_wakeup
asyncio.BaseEventLoop.shutdown_default_executor = _shutdown_default_executor_inline


async def _run_sync_via_asyncio_to_thread(
    func: Callable[..., T],
    *args: Any,
    abandon_on_cancel: bool = False,
    cancellable: bool | None = None,
    limiter: Any = None,
) -> T:
    """Use asyncio's executor path when AnyIO worker queues miss wakeups."""
    del abandon_on_cancel, limiter
    if cancellable is not None:
        warn(
            "The `cancellable=` keyword argument to `anyio.to_thread.run_sync` is "
            "deprecated since AnyIO 4.1.0; use `abandon_on_cancel=` instead",
            DeprecationWarning,
            stacklevel=2,
        )
    future: concurrent.futures.Future[T] = concurrent.futures.Future()
    context = copy_context()

    def runner() -> None:
        try:
            future.set_result(context.run(func, *args))
        except BaseException as exc:
            future.set_exception(exc)

    threading.Thread(target=runner, name="pytest-anyio-worker", daemon=True).start()
    while not future.done():
        await asyncio.sleep(0.001)
    return future.result()


def _wait_for_cross_thread_result(loop: asyncio.AbstractEventLoop, future: concurrent.futures.Future[T]) -> T:
    write_to_self = getattr(loop, "_write_to_self", None)
    while not future.done():
        if callable(write_to_self):
            write_to_self()
        time.sleep(0.001)
    return future.result()


def _run_sync_from_thread_with_wakeup(
    cls,
    func: Callable[..., T],
    args: tuple[Any, ...],
    token: object,
) -> T:
    @wraps(func)
    def wrapper() -> None:
        try:
            _asyncio.set_current_async_library("asyncio")
            future.set_result(func(*args))
        except BaseException as exc:
            future.set_exception(exc)
            if not isinstance(exc, Exception):
                raise

    loop = token or _asyncio.threadlocals.current_token.native_token
    if loop.is_closed():
        raise _asyncio.RunFinishedError
    future: concurrent.futures.Future[T] = concurrent.futures.Future()
    loop.call_soon_threadsafe(wrapper)
    return _wait_for_cross_thread_result(loop, future)


def _run_async_from_thread_with_wakeup(
    cls,
    func: Callable[..., Awaitable[T]],
    args: tuple[Any, ...],
    token: object,
) -> T:
    loop = token or _asyncio.threadlocals.current_token.native_token
    if loop.is_closed():
        raise _asyncio.RunFinishedError
    context = copy_context()
    context.run(_asyncio.set_current_async_library, "asyncio")
    future = context.run(asyncio.run_coroutine_threadsafe, func(*args), loop=loop)
    return _wait_for_cross_thread_result(loop, future)


anyio.to_thread.run_sync = _run_sync_via_asyncio_to_thread
_asyncio.AsyncIOBackend.run_sync_from_thread = classmethod(_run_sync_from_thread_with_wakeup)
_asyncio.AsyncIOBackend.run_async_from_thread = classmethod(_run_async_from_thread_with_wakeup)


class _ThreadlessTestClient:
    """Small TestClient replacement that avoids AnyIO's cross-thread portal."""

    def __init__(
        self,
        app,
        base_url: str = "http://testserver",
        raise_server_exceptions: bool = True,
        follow_redirects: bool = True,
        **_: Any,
    ) -> None:
        self.app = app
        self.base_url = base_url
        self.raise_server_exceptions = raise_server_exceptions
        self.follow_redirects = follow_redirects
        self.cookies = httpx.Cookies()
        self._lifespan_ctx = None
        self._lifespan_enter_count = 0
        self._loop: asyncio.AbstractEventLoop | None = None
        self._async_client: httpx.AsyncClient | None = None

    def _get_lifespan_context(self):
        return getattr(getattr(self.app, "router", None), "lifespan_context", None)

    def _build_async_client(self, follow_redirects: bool) -> httpx.AsyncClient:
        transport = httpx.ASGITransport(
            app=self.app,
            raise_app_exceptions=self.raise_server_exceptions,
        )
        return httpx.AsyncClient(
            transport=transport,
            base_url=self.base_url,
            follow_redirects=follow_redirects,
            cookies=self.cookies,
        )

    def __enter__(self):
        if self._lifespan_enter_count == 0:
            self._loop = asyncio.new_event_loop()
            lifespan_context = self._get_lifespan_context()
            if callable(lifespan_context):
                self._lifespan_ctx = lifespan_context(self.app)
                self._loop.run_until_complete(self._lifespan_ctx.__aenter__())
            self._async_client = self._build_async_client(self.follow_redirects)
        self._lifespan_enter_count += 1
        return self

    def __exit__(self, *args: Any) -> None:
        if self._lifespan_enter_count == 0:
            return None

        self._lifespan_enter_count -= 1
        if self._lifespan_enter_count == 0 and self._loop is not None:
            try:
                async def _close() -> None:
                    if self._async_client is not None:
                        await self._async_client.aclose()
                    if self._lifespan_ctx is not None:
                        await self._lifespan_ctx.__aexit__(*args)

                self._loop.run_until_complete(_close())
            finally:
                self._lifespan_ctx = None
                self._async_client = None
                self._loop.close()
                self._loop = None
        return None

    def request(self, method: str, url: str, **kwargs: Any) -> httpx.Response:
        follow_redirects = kwargs.pop("follow_redirects", self.follow_redirects)
        kwargs.pop("allow_redirects", None)

        if self._lifespan_enter_count > 0 and self._loop is not None and self._async_client is not None:
            response = self._loop.run_until_complete(
                self._async_client.request(method, url, follow_redirects=follow_redirects, **kwargs)
            )
            self.cookies = httpx.Cookies(self._async_client.cookies)
            return response

        async def _send() -> httpx.Response:
            async with self._build_async_client(follow_redirects) as client:
                response = await client.request(method, url, **kwargs)
                self.cookies = httpx.Cookies(client.cookies)
                return response

        return asyncio.run(_send())

    def get(self, url: str, **kwargs: Any) -> httpx.Response:
        return self.request("GET", url, **kwargs)

    def post(self, url: str, **kwargs: Any) -> httpx.Response:
        return self.request("POST", url, **kwargs)

    def patch(self, url: str, **kwargs: Any) -> httpx.Response:
        return self.request("PATCH", url, **kwargs)

    def put(self, url: str, **kwargs: Any) -> httpx.Response:
        return self.request("PUT", url, **kwargs)

    def delete(self, url: str, **kwargs: Any) -> httpx.Response:
        return self.request("DELETE", url, **kwargs)

    def head(self, url: str, **kwargs: Any) -> httpx.Response:
        return self.request("HEAD", url, **kwargs)


fastapi.testclient.TestClient = _ThreadlessTestClient
starlette.testclient.TestClient = _ThreadlessTestClient
