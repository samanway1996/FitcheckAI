import os
import tempfile
import unittest
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import httpx
from fastapi.testclient import TestClient

from fitcheck import store
from fitcheck.main import app


class CatalogAndLiveTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        env = patch.dict(os.environ, {"FITCHECK_DB": f"{directory.name}/catalog.sqlite3"})
        env.start()
        self.addCleanup(env.stop)
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

    def create(self, category):
        response = self.client.post("/api/assessments", json={"category": category, "budget_inr": 500_000})
        self.assertEqual(response.status_code, 201)
        return response.json()

    def confirm(self, state, field, **evidence):
        response = self.client.post(f"/api/assessments/{state['id']}/confirm", json={
            "revision": state["revision"],
            "operation_id": str(uuid4()),
            "evidence": {"field": field, **evidence},
        })
        self.assertEqual(response.status_code, 200)
        return response.json()

    def switch(self, state, category):
        response = self.client.patch(f"/api/assessments/{state['id']}/preferences", json={
            "revision": state["revision"],
            "operation_id": str(uuid4()),
            "category": category,
        })
        self.assertEqual(response.status_code, 200)
        return response.json()

    def test_catalog_lists_only_the_requested_appliance_category(self):
        for category in ("refrigerator", "washing_machine", "dishwasher", "microwave"):
            with self.subTest(category=category):
                state = self.create(category)
                self.assertTrue(state["products"])
                self.assertEqual({sku["category"] for sku in state["products"]}, {category})
                self.assertEqual(len({sku["id"] for sku in state["products"]}), len(state["products"]))

    def test_dishwasher_and_microwave_keep_separate_installation_measurements(self):
        state = self.create("dishwasher")
        state = self.confirm(state, "placement_width", low=60, unit="cm")
        state = self.switch(state, "microwave")
        self.assertEqual(state["confirmed"], {})
        state = self.confirm(state, "placement_width", low=49, unit="cm")
        state = self.switch(state, "dishwasher")
        self.assertEqual(state["confirmed"]["placement_width"]["low"], "60")
        state = self.switch(state, "microwave")
        self.assertEqual(state["confirmed"]["placement_width"]["low"], "49")

    def test_unknown_cord_specification_cannot_pass_a_measured_route(self):
        specimen = {
            **next(row for row in store.CATALOG if row["id"] == "R-330"),
            "power": {"supply": None, "cordLengthMm": None},
        }
        with patch.object(store, "CATALOG", [specimen]):
            state = self.create("refrigerator")
            state = self.confirm(state, "power_distance", low=120, unit="cm")
        checks = {check["field"]: check for check in state["products"][0]["checks"]}
        self.assertEqual(checks["power_distance"]["status"], "PENDING")
        self.assertIsNone(checks["power_distance"]["maximumMm"])

    def test_appliance_size_cannot_substitute_for_unknown_installation_and_packaging_specs(self):
        specimen = {
            **next(row for row in store.CATALOG if row["id"] == "R-330"),
            "placementMm": None,
            "packagedMm": None,
        }
        with patch.object(store, "CATALOG", [specimen]):
            state = self.create("refrigerator")
            state = self.confirm(state, "placement_width", low=100, unit="cm")
            state = self.confirm(state, "doorway", low=100, unit="cm")
        checks = {check["field"]: check for check in state["products"][0]["checks"]}
        for field in ("placement_width", "doorway"):
            with self.subTest(field=field):
                self.assertEqual(checks[field]["status"], "PENDING")
                self.assertIsNone(checks[field]["requiredMm"])

    def test_live_access_code_is_required_before_token_issuance(self):
        provider = AsyncMock(spec=httpx.AsyncClient)
        provider.__aenter__.return_value = provider
        provider.post.return_value = httpx.Response(
            200,
            json={"name": "ephemeral-test-token"},
            request=httpx.Request("POST", "https://generativelanguage.googleapis.com/v1beta/auth_tokens"),
        )
        with (
            patch.dict(os.environ, {
                "FITCHECK_LIVE_ACCESS_CODE": "demo-test-code",
                "GEMINI_API_KEY": "test-api-key",
                "K_SERVICE": "fitcheck-test",
            }),
            patch("fitcheck.main.httpx.AsyncClient", return_value=provider),
        ):
            health = self.client.get("/api/health")
            self.assertTrue(health.json()["accessCodeRequired"])
            self.assertNotIn("demo-test-code", health.text)
            self.assertEqual(self.client.post("/api/live/token").status_code, 403)
            self.assertEqual(self.client.post("/api/live/token", headers={
                "X-FitCheck-Access": "incorrect",
            }).status_code, 403)
            provider.post.assert_not_called()
            token = self.client.post("/api/live/token", headers={"X-FitCheck-Access": "demo-test-code"})

        self.assertEqual(token.status_code, 200)
        self.assertEqual(token.headers["cache-control"], "no-store")
        self.assertEqual(token.json()["token"], "ephemeral-test-token")
        self.assertNotIn("test-api-key", token.text)
        self.assertNotIn("demo-test-code", token.text)
        provider.post.assert_awaited_once()
        payload = provider.post.await_args.kwargs["json"]
        self.assertEqual(payload["uses"], 1)
        self.assertIn("contextWindowCompression", payload["bidiGenerateContentSetup"])
        self.assertIn("sessionResumption", payload["bidiGenerateContentSetup"])

    def test_hosted_live_cannot_mint_tokens_without_an_access_code(self):
        with (
            patch.dict(os.environ, {
                "FITCHECK_LIVE_ACCESS_CODE": "",
                "GEMINI_API_KEY": "test-api-key",
                "K_SERVICE": "fitcheck-test",
            }),
            patch("fitcheck.main.httpx.AsyncClient") as provider,
        ):
            response = self.client.post("/api/live/token")

        self.assertEqual(response.status_code, 503)
        provider.assert_not_called()
