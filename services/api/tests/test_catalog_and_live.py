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

    def test_catalog_has_packaging_dimensions_and_provenance_for_each_sku(self):
        for sku in store.CATALOG:
            with self.subTest(sku=sku["id"]):
                package = sku["packagedMm"]
                self.assertEqual(set(package), {"width", "depth", "height"})
                self.assertTrue(all(value > 0 for value in package.values()))
                packaging = sku["packaging"]
                self.assertIn(packaging["kind"], {"manufacturer", "retailer", "estimate", "demo"})
                if packaging["kind"] in {"manufacturer", "retailer"}:
                    self.assertTrue(packaging["sourceUrl"].startswith("https://"))
                if packaging["kind"] == "estimate":
                    for axis, packaged_size in package.items():
                        raw_size = sku["productMm"][axis] + packaging["allowanceMm"][axis]
                        self.assertGreaterEqual(packaged_size, raw_size)
                        self.assertLess(packaged_size - raw_size, packaging["roundUpMm"])

    def test_packaging_estimates_flag_route_risk_without_deciding_delivery_readiness(self):
        estimate = next(row for row in store.CATALOG if row["packaging"]["kind"] == "estimate")
        with patch.object(store, "CATALOG", [estimate]):
            state = self.create(estimate["category"])
            minimum_cm = estimate["packagedMm"]["width"] / 10
            for width, expected in [(minimum_cm - 1, "FAIL"), (minimum_cm, "PASS")]:
                state = self.confirm(state, "doorway", low=width, unit="cm")
                sku = state["products"][0]
                check = next(check for check in sku["checks"] if check["field"] == "doorway")
                self.assertEqual(check["estimateStatus"], expected)
                self.assertEqual(check["status"], "PENDING")
                self.assertEqual(sku["status"], "PENDING")
                self.assertNotEqual(state["walkthroughChecks"]["delivery"]["field"], "doorway")

    def test_placement_batch_is_validated_and_saved_under_one_revision(self):
        state = self.create("washing_machine")
        path = f"/api/assessments/{state['id']}/confirm"
        evidence = [{"field": f"placement_{axis}", "low": value, "unit": "cm"}
                    for axis, value in [("width", 75), ("depth", 70), ("height", 95)]]
        request = {"revision": state["revision"], "operation_id": str(uuid4()), "evidence": evidence}
        invalid = self.client.post(path, json={**request, "evidence": [evidence[0], evidence[0]]})
        self.assertEqual(invalid.status_code, 422)
        self.assertEqual(self.client.get(f"/api/assessments/{state['id']}").json()["confirmed"], {})
        result = self.client.post(path, json=request)
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(result.json()["revision"], state["revision"] + 1)
        self.assertEqual(set(result.json()["confirmed"]), {item["field"] for item in evidence})
        self.assertEqual(self.client.post(path, json=request).json()["revision"], result.json()["revision"])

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

    def test_freestanding_placement_uses_the_buffer_with_or_without_catalog_clearance(self):
        fridge = next(row for row in store.CATALOG if row["id"] == "R-330")
        specimen = {**fridge, "placementMm": None, "packagedMm": None}
        with patch.object(store, "CATALOG", [specimen]):
            state = self.create("refrigerator")
            state = self.confirm(state, "placement_width", low=73, unit="cm")
            state = self.confirm(state, "doorway", low=100, unit="cm")
        product = state["products"][0]
        self.assertEqual(product["placementBufferMm"], 20)
        checks = {check["field"]: check for check in product["checks"]}
        self.assertEqual(checks["placement_width"]["status"], "PASS")
        self.assertEqual(checks["placement_width"]["requiredMm"], 730)
        self.assertEqual(checks["doorway"]["status"], "PENDING")
        with patch.object(store, "CATALOG", [fridge]):
            restored = self.client.get(f"/api/assessments/{state['id']}").json()
        restored_width = next(check for check in restored["products"][0]["checks"] if check["field"] == "placement_width")
        self.assertEqual(restored_width, checks["placement_width"])

    def test_buffered_fit_uses_the_full_range_and_exact_fractional_threshold(self):
        specimen = {
            **next(row for row in store.CATALOG if row["id"] == "R-330"),
            "productMm": {"width": 710.5, "depth": 660, "height": 1670},
        }
        with patch.object(store, "CATALOG", [specimen]):
            state = self.create("refrigerator")
            for evidence, status in [
                ({"low": 72, "high": 74}, "PENDING"),
                ({"low": 73.04}, "FAIL"),
                ({"low": 73.05}, "PASS"),
            ]:
                state = self.confirm(state, "placement_width", **evidence, unit="cm")
                placement = next(check for check in state["products"][0]["checks"] if check["field"] == "placement_width")
                self.assertEqual(placement["status"], status)
                self.assertEqual(placement["requiredMm"], 730.5)

    def test_built_in_uses_cabinet_opening_without_the_freestanding_buffer(self):
        specimen = next(row for row in store.CATALOG if row["id"] == "BFL553MS0I")
        with patch.object(store, "CATALOG", [specimen]):
            state = self.create("microwave")
            state = self.confirm(state, "placement_width", low=56, unit="cm")
        product = state["products"][0]
        check = next(check for check in product["checks"] if check["field"] == "placement_width")
        self.assertIsNone(product["placementBufferMm"])
        self.assertEqual((check["requiredMm"], check["maximumMm"], check["status"]), (560, 568, "PASS"))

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
