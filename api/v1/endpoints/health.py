# -*- coding: utf-8 -*-
"""
===================================
健康检查接口
===================================

职责：
1. 提供 /api/v1/health 健康检查接口（保持原有浅探针契约）
2. 提供 /api/v1/health/live 与 /api/v1/health/ready：
   - live 只表示进程还在；
   - ready 额外检查数据库、任务队列、调度器和数据源熔断状态，
     数据库不可用时返回 503，供容器/负载均衡器判断是否接流量。
"""

from __future__ import annotations

import logging
import time
from datetime import datetime
from typing import Any, Dict

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from sqlalchemy import text

from api.v1.schemas.common import (
    HealthComponent,
    HealthReadyResponse,
    HealthResponse,
)

router = APIRouter()
logger = logging.getLogger(__name__)

# 健康检查必须快速返回；SQLite 的 busy_timeout 默认 5s，这里用硬上限兜底。
_DB_READY_TIMEOUT_SECONDS = 2.0


def _elapsed_ms(started_at: float) -> int:
    return int((time.monotonic() - started_at) * 1000)


def _check_database_ready() -> bool:
    """Raise when the database cannot answer a trivial query."""
    from src.storage import DatabaseManager

    db = DatabaseManager.get_instance()
    with db.get_session() as session:
        session.execute(text("SELECT 1"))
    return True


def _database_component() -> HealthComponent:
    from data_provider.call_guard import call_with_deadline

    started_at = time.monotonic()
    try:
        ready = call_with_deadline(
            _check_database_ready,
            timeout_seconds=_DB_READY_TIMEOUT_SECONDS,
            description="health.database",
            default=False,
        )
    except Exception as exc:  # noqa: BLE001 - readiness must report, not raise
        logger.warning("readiness database check failed: %s", exc)
        return HealthComponent(
            status="failed",
            detail={"error": type(exc).__name__, "latency_ms": _elapsed_ms(started_at)},
        )
    if not ready:
        return HealthComponent(
            status="failed",
            detail={"error": "timeout", "latency_ms": _elapsed_ms(started_at)},
        )
    return HealthComponent(status="ok", detail={"latency_ms": _elapsed_ms(started_at)})


def _task_queue_component() -> HealthComponent:
    try:
        from src.services.task_queue import get_task_queue

        return HealthComponent(status="ok", detail=get_task_queue().get_task_stats())
    except Exception as exc:  # noqa: BLE001 - diagnostics only
        return HealthComponent(status="failed", detail={"error": type(exc).__name__})


def _scheduler_component() -> HealthComponent:
    try:
        from src.services.runtime_scheduler import get_runtime_scheduler_service

        scheduler = get_runtime_scheduler_service()
        if scheduler is None:
            return HealthComponent(status="disabled", detail={"running": False})
        detail = scheduler.status()
        return HealthComponent(
            status="degraded" if detail.get("last_error") else "ok",
            detail=detail,
        )
    except Exception as exc:  # noqa: BLE001 - diagnostics only
        return HealthComponent(status="failed", detail={"error": type(exc).__name__})


def _data_sources_component() -> HealthComponent:
    detail: Dict[str, Any] = {}
    try:
        from data_provider.realtime_types import (
            get_chip_circuit_breaker,
            get_realtime_circuit_breaker,
        )

        detail["realtime"] = get_realtime_circuit_breaker().get_status()
        detail["chip"] = get_chip_circuit_breaker().get_status()
    except Exception as exc:  # noqa: BLE001 - diagnostics only
        detail["error"] = type(exc).__name__
    try:
        from data_provider.base import DataFetcherManager

        detail["daily"] = DataFetcherManager.get_daily_source_health_status()
    except Exception as exc:  # noqa: BLE001 - diagnostics only
        detail["daily_error"] = type(exc).__name__
    return HealthComponent(status="ok", detail=detail)


@router.get("/health", response_model=HealthResponse)
async def health_check() -> HealthResponse:
    """
    健康检查接口

    用于负载均衡器或监控系统检查服务状态

    Returns:
        HealthResponse: 包含服务状态和时间戳
    """
    return HealthResponse(
        status="ok",
        timestamp=datetime.now().isoformat()
    )


@router.get(
    "/health/live",
    response_model=HealthResponse,
    summary="Liveness probe",
    description="Process-only liveness check; it never touches the database.",
)
async def health_live() -> HealthResponse:
    return HealthResponse(status="ok", timestamp=datetime.now().isoformat())


@router.get(
    "/health/ready",
    response_model=HealthReadyResponse,
    responses={503: {"model": HealthReadyResponse, "description": "A dependency is unavailable"}},
    summary="Readiness probe",
    description=(
        "Readiness check with diagnostics for the database, task queue, "
        "scheduler and data-source circuit breakers. Returns 503 when the "
        "database cannot answer."
    ),
)
async def health_ready() -> Any:
    components = {
        "database": _database_component(),
        "task_queue": _task_queue_component(),
        "scheduler": _scheduler_component(),
        "data_sources": _data_sources_component(),
    }
    overall = "ok" if components["database"].status == "ok" else "failed"
    payload = HealthReadyResponse(
        status=overall,
        timestamp=datetime.now().isoformat(),
        components=components,
    )
    if overall != "ok":
        return JSONResponse(status_code=503, content=payload.model_dump())
    return payload
