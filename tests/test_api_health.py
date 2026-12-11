# -*- coding: utf-8 -*-
"""Tests for health check endpoints: /health, /api/health and /api/v1/health."""

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from api.app import create_app


def _make_client():
    temp_dir = tempfile.TemporaryDirectory()
    return temp_dir, TestClient(create_app(static_dir=Path(temp_dir.name)))


class HealthEndpointTestCase(unittest.TestCase):
    """Health endpoints should return 200 with valid payload."""

    @classmethod
    def setUpClass(cls):
        cls._temp_dir, cls.client = _make_client()

    @classmethod
    def tearDownClass(cls):
        cls._temp_dir.cleanup()

    def test_api_health_returns_200(self):
        resp = self.client.get("/api/health")
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertEqual(body["status"], "ok")
        self.assertIn("timestamp", body)

    def test_root_health_returns_200(self):
        resp = self.client.get("/health")
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertEqual(body["status"], "ok")
        self.assertIn("timestamp", body)

    def test_api_v1_health_returns_200(self):
        resp = self.client.get("/api/v1/health")
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertEqual(body["status"], "ok")
        self.assertIn("timestamp", body)

    def test_api_v1_health_live_returns_200(self):
        resp = self.client.get("/api/v1/health/live")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json()["status"], "ok")

    def test_api_v1_health_ready_reports_components(self):
        with patch("api.v1.endpoints.health._check_database_ready", return_value=True):
            resp = self.client.get("/api/v1/health/ready")

        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertEqual(body["status"], "ok")
        self.assertEqual(body["components"]["database"]["status"], "ok")
        self.assertIn("task_queue", body["components"])
        self.assertIn("scheduler", body["components"])
        self.assertIn("data_sources", body["components"])

    def test_api_v1_health_ready_returns_503_when_database_fails(self):
        with patch(
            "api.v1.endpoints.health._check_database_ready",
            side_effect=RuntimeError("db down"),
        ):
            resp = self.client.get("/api/v1/health/ready")

        self.assertEqual(resp.status_code, 503)
        body = resp.json()
        self.assertEqual(body["status"], "failed")
        self.assertEqual(body["components"]["database"]["status"], "failed")

    def test_api_v1_health_ready_marks_open_breakers_degraded(self):
        class _OpenBreaker:
            def get_status(self):
                return {"akshare_em": "open"}

        with (
            patch("api.v1.endpoints.health._check_database_ready", return_value=True),
            patch(
                "data_provider.realtime_types.get_realtime_circuit_breaker",
                return_value=_OpenBreaker(),
            ),
            patch(
                "data_provider.realtime_types.get_chip_circuit_breaker",
                return_value=_OpenBreaker(),
            ),
        ):
            resp = self.client.get("/api/v1/health/ready")

        self.assertEqual(resp.status_code, 200)
        data_sources = resp.json()["components"]["data_sources"]
        self.assertEqual(data_sources["status"], "degraded")
        self.assertIn("realtime:akshare_em", data_sources["detail"]["tripped"])
        # 熔断只影响行情能力，不应把整个 API 判定为不可用。
        self.assertEqual(resp.json()["status"], "ok")

    def test_root_health_is_not_handled_by_spa_fallback(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            static_dir = Path(temp_dir)
            (static_dir / "assets").mkdir()
            (static_dir / "index.html").write_text("<!doctype html><div id=\"root\"></div>", encoding="utf-8")

            client = TestClient(create_app(static_dir=static_dir))
            resp = client.get("/health")

        self.assertEqual(resp.status_code, 200)
        self.assertIn("application/json", resp.headers["content-type"])
        self.assertEqual(resp.json()["status"], "ok")


class HealthEndpointAuthEnabledTestCase(unittest.TestCase):
    """Health endpoints must remain accessible when admin auth is enabled."""

    @classmethod
    def setUpClass(cls):
        cls._patcher = patch("api.middlewares.auth.is_auth_enabled", return_value=True)
        cls._patcher.start()
        cls._temp_dir, cls.client = _make_client()

    @classmethod
    def tearDownClass(cls):
        cls._temp_dir.cleanup()
        cls._patcher.stop()

    def test_api_health_returns_200_when_auth_enabled(self):
        resp = self.client.get("/api/health")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json()["status"], "ok")

    def test_root_health_returns_200_when_auth_enabled(self):
        resp = self.client.get("/health")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json()["status"], "ok")

    def test_api_v1_health_returns_200_when_auth_enabled(self):
        resp = self.client.get("/api/v1/health")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json()["status"], "ok")

    def test_api_v1_health_live_and_ready_are_exempt_when_auth_enabled(self):
        live = self.client.get("/api/v1/health/live")
        self.assertEqual(live.status_code, 200)

        with patch("api.v1.endpoints.health._check_database_ready", return_value=True):
            ready = self.client.get("/api/v1/health/ready")
        self.assertEqual(ready.status_code, 200)


if __name__ == "__main__":
    unittest.main()
