# -*- coding: utf-8 -*-
"""给无法自行设置超时的第三方调用套一个硬截止时间。

akshare / pytdx 的底层请求不暴露 timeout 参数：对端一旦挂住，调用线程会一直阻塞，
把整轮分析拖到超时（大盘复盘实测有过单块 20s+ 的情况）。这里用守护线程 + join 兜底，
超时后返回默认值；被放弃的线程仍在后台跑，但不会再阻塞调用方。

为什么不统一用 ``socket.setdefaulttimeout``：那是进程级副作用，会同时改变
uvicorn、litellm、数据库驱动的 socket 行为，风险远大于收益。

为什么不用 ``akshare_fetcher._akshare_call_with_timeout`` 那套多进程实现：
pytdx 的连接对象无法跨进程传递，实时行情接口每次另起子进程的启动成本
（重新 import akshare）也高于这次要省的等待时间，所以这里只保留线程兜底。
"""

from __future__ import annotations

import logging
import threading
from typing import Any, Callable

logger = logging.getLogger(__name__)


def call_with_deadline(
    func: Callable[..., Any],
    *args: Any,
    timeout_seconds: float,
    description: str = "",
    default: Any = None,
    **kwargs: Any,
) -> Any:
    """在守护线程里执行 ``func``，超过 ``timeout_seconds`` 返回 ``default``。

    ``func`` 抛出的异常会原样抛给调用方，保持原有的 try/except 语义不变；
    只有「迟迟不返回」这一种情况被转成默认值。
    """
    if not timeout_seconds or timeout_seconds <= 0:
        return func(*args, **kwargs)

    label = description or getattr(func, "__name__", "call")
    box: dict[str, Any] = {}

    def _runner() -> None:
        try:
            box["value"] = func(*args, **kwargs)
        except BaseException as exc:  # noqa: BLE001 - 由调用方决定如何处理
            box["error"] = exc

    thread = threading.Thread(target=_runner, name=f"deadline:{label}", daemon=True)
    thread.start()
    thread.join(timeout_seconds)

    if thread.is_alive():
        logger.warning(
            "[调用超时] %s 超过 %.1fs 仍未返回，放弃本次结果（线程转后台，不再阻塞）",
            label,
            timeout_seconds,
        )
        return default

    if "error" in box:
        raise box["error"]
    return box.get("value")
