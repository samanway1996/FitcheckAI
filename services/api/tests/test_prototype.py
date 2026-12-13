import os
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

from fastapi.testclient import TestClient

from fitcheck.main import app


class PrototypeTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        env = patch.dict(os.environ, {"FITCHECK_DB": f"{self.directory.name}/test.sqlite3"})
        env.start()
        self.addCleanup(env.stop)
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        self.assessment = self.client.post("/api/assessments", json={"order_id": "demo-order"}).json()
        self.path = f"/api/assessments/{self.assessment['id']}"

    def confirm(self, revision, field, operation=None, **evidence):
        return self.client.post(self.path + "/confirm", json={
            "revision": revision, "operation_id": operation or str(uuid4()),
            "evidence": {"field": field, **evidence},
        })

    def check_states(self, state, field):
        return [next(check["status"] for check in sku["checks"] if check["field"] == field)
                for sku in state["products"]]

    def test_doorway_correction_and_remaining_lift(self):
        self.assertEqual(self.check_states(self.assessment, "doorway"), ["PENDING", "PENDING"])
        first = self.confirm(0, "doorway", low=75, high=80, unit="cm").json()
        self.assertEqual(self.check_states(first, "doorway"), ["PENDING", "PASS"])
        corrected = self.confirm(1, "doorway", low=76, high=77, unit="cm").json()
        self.assertEqual(self.check_states(corrected, "doorway"), ["FAIL", "PASS"])
        self.assertEqual([sku["status"] for sku in corrected["products"]], ["FAIL", "PENDING"])
        self.assertEqual(corrected["nextCheck"]["field"], "lift")
        self.assertEqual(self.client.get(self.path).json()["orderId"], "demo-order")

    def test_same_operation_cannot_replace_latest_evidence(self):
        operation = str(uuid4())
        self.assertEqual(self.confirm(0, "doorway", operation, low=75, unit="cm").status_code, 200)
        self.assertEqual(self.confirm(1, "doorway", low=80, unit="cm").status_code, 200)
        replay = self.confirm(0, "doorway", operation, low=75, unit="cm")
        self.assertEqual(replay.json()["revision"], 2)
        self.assertEqual(self.check_states(replay.json(), "doorway"), ["PASS", "PASS"])
        self.assertEqual(self.confirm(2, "doorway", operation, low=74, unit="cm").status_code, 409)
        self.assertEqual(self.confirm(1, "doorway", low=76, unit="cm").status_code, 409)

    def test_unknown_units_exact_threshold_and_invalid_range(self):
        unknown = self.confirm(0, "doorway", low=90).json()
        self.assertEqual(self.check_states(unknown, "doorway"), ["PENDING", "PENDING"])
        invalid = self.confirm(1, "doorway", low=80, high=70, unit="cm")
        self.assertEqual(invalid.status_code, 422)
        exact = self.confirm(1, "doorway", low=0.78, unit="m").json()
        self.assertEqual(self.check_states(exact, "doorway"), ["PASS", "PASS"])
        inches = self.confirm(2, "doorway", low=29, unit="in").json()
        self.assertEqual(self.check_states(inches, "doorway"), ["FAIL", "FAIL"])

    def test_skip_and_review_preserve_pending(self):
        skip = self.client.post(self.path + "/skip/doorway", json={
            "revision": 0, "operation_id": str(uuid4()),
        })
        self.assertEqual(skip.json()["nextCheck"]["field"], "lift")
        self.assertEqual(self.check_states(skip.json(), "doorway"), ["PENDING", "PENDING"])
        first = self.client.post(self.path + "/review").json()["review"]
        second = self.client.post(self.path + "/review").json()["review"]
        self.assertEqual(first, second)
        self.assertIn("doorway", first["openChecks"][0]["checks"])

    def test_requires_every_applicable_check_to_pass(self):
        state = self.client.post("/api/assessments", json={"requires_lift": False}).json()
        self.path = f"/api/assessments/{state['id']}"
        for revision, (field, evidence) in enumerate({
            "doorway": {"low": 80, "unit": "cm"}, "doorway_height": {"low": 200, "unit": "cm"},
            "placement_width": {"low": 80, "unit": "cm"},
            "placement_depth": {"low": 80, "unit": "cm"}, "placement_height": {"low": 190, "unit": "cm"},
            "route": {"observation": "yes"}, "power": {"observation": "yes"},
        }.items()):
            result = self.confirm(revision, field, **evidence).json()
            self.assertEqual(result["products"][0]["status"], "PASS" if field == "power" else "PENDING")

    def test_preferences_update_shortlist_without_losing_evidence(self):
        measured = self.confirm(0, "doorway", low=76, high=77, unit="cm").json()
        self.assertEqual(measured["revision"], 1)
        preference = {"revision": 1, "operation_id": str(uuid4()), "budget_inr": 42000,
                      "requires_lift": False}
        path = self.path + "/preferences"
        updated = self.client.patch(path, json=preference).json()
        self.assertEqual(updated["revision"], 2)
        self.assertEqual(updated["confirmed"], measured["confirmed"])
        self.assertEqual([sku["id"] for sku in updated["products"]], ["R-330"])
        self.assertFalse(any(check["field"] == "lift" for check in updated["products"][0]["checks"]))
        self.assertEqual(self.client.patch(path, json=preference).json()["revision"], 2)
        self.assertEqual(self.client.patch(path, json={**preference, "budget_inr": 50000}).status_code, 409)

    def test_economics_and_idempotent_usage(self):
        scenario = self.client.post("/api/economics", json={}).json()
        self.assertAlmostEqual(scenario["costPerOrder"], 15)
        self.assertAlmostEqual(scenario["netPerOrder"], 9)
        self.assertAlmostEqual(scenario["breakEvenPoints"], 0.9375)
        path = f"{self.path}/usage/{uuid4()}"
        event = {"model": "gemini-3.8-live",
                 "promptTokensDetails": [{"modality": "AUDIO", "tokenCount": 1000}],
                 "responseTokensDetails": [{"modality": "AUDIO", "tokenCount": 500}]}
        for _ in range(2):
            usage = self.client.put(path, json=event).json()
            self.assertEqual(usage["pricedTurns"], 1)
            self.assertAlmostEqual(usage["estimatedUsd"], 0.009)

    def test_rehearsal_costs_do_not_include_other_runs(self):
        first, second = str(uuid4()), str(uuid4())
        for model, run in (("gemini-3.8-live", first), ("gemini-4-live", second)):
            result = self.client.put(f"{self.path}/usage/{uuid4()}", json={
                "rehearsal_id": run, "model": model,
                "promptTokensDetails": [{"modality": "VIDEO", "tokenCount": 1000}],
                "responseTokensDetails": [{"modality": "AUDIO", "tokenCount": 1000}],
            })
            self.assertEqual(result.status_code, 200)
        rehearsal = self.client.get(self.path + "/cost", params={"rehearsal_id": second}).json()
        self.assertEqual(rehearsal["pricedTurns"], 1)
        self.assertAlmostEqual(rehearsal["estimatedUsd"], 0.013)
        self.assertEqual(self.client.get(self.path + "/cost").json()["pricedTurns"], 2)

    def test_missing_live_key_leaves_offline_flow_available(self):
        with patch.dict(os.environ, {"GEMINI_API_KEY": "", "K_SERVICE": "", "FITCHECK_LIVE_ACCESS_CODE": ""}):
            self.assertFalse(self.client.get("/api/health").json()["liveConfigured"])
            self.assertEqual(self.client.post("/api/live/token").status_code, 503)
