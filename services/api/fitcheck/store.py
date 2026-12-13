import json
import os
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

from .feasibility import Evidence, evaluate, next_check

ROOT = Path(__file__).resolve().parents[3]
CATALOG = json.loads((ROOT / "data/catalog/demo.json").read_text())


class MissingAssessment(Exception):
    pass


class RevisionConflict(Exception):
    pass


@contextmanager
def connection():
    database = sqlite3.connect(os.getenv("FITCHECK_DB", "fitcheck.sqlite3"), timeout=5)
    try:
        with database:
            database.execute("""CREATE TABLE IF NOT EXISTS assessments
                (id TEXT PRIMARY KEY, state TEXT NOT NULL)""")
            yield database
    finally:
        database.close()


def load(database, assessment_id):
    row = database.execute("SELECT state FROM assessments WHERE id = ?", (assessment_id,)).fetchone()
    if row is None:
        raise MissingAssessment
    return json.loads(row[0])


def snapshot(state):
    catalog = [sku for sku in CATALOG if sku["price"] <= state["budgetInr"]]
    evidence = {field: Evidence.model_validate(item) for field, item in state["confirmed"].items()}
    products = evaluate(catalog, evidence, state["requiresLift"])
    return {key: value for key, value in state.items() if key != "operations"} | {
        "products": products,
        "nextCheck": next_check(products, state["skipped"]),
    }


def create(budget, requires_lift, order_id):
    state = {
        "id": str(uuid4()), "orderId": order_id, "revision": 0, "budgetInr": budget,
        "requiresLift": requires_lift, "confirmed": {}, "skipped": [],
        "operations": {}, "review": None, "usage": {},
    }
    with connection() as database:
        database.execute("INSERT INTO assessments VALUES (?, ?)", (state["id"], json.dumps(state)))
    return snapshot(state)


def read(assessment_id):
    with connection() as database:
        return snapshot(load(database, assessment_id))


def mutate(assessment_id, change):
    with connection() as database:
        database.execute("BEGIN IMMEDIATE")
        state = load(database, assessment_id)
        if change(state):
            database.execute("UPDATE assessments SET state = ? WHERE id = ?",
                             (json.dumps(state), assessment_id))
        return snapshot(state)


def confirm(assessment_id, revision, operation_id, field, evidence):
    payload = {"field": field, "evidence": evidence.model_dump(mode="json") if evidence else None}

    def change(state):
        if operation_id in state["operations"]:
            if state["operations"][operation_id] != payload:
                raise RevisionConflict
            return False
        if state["revision"] != revision or (field == "lift" and not state["requiresLift"]):
            raise RevisionConflict
        if evidence:
            state["confirmed"][field] = payload["evidence"]
        else:
            state["confirmed"].pop(field, None)
        skipped = set(state["skipped"])
        if evidence:
            skipped.discard(field)
        else:
            skipped.add(field)
        state["skipped"] = sorted(skipped)
        state["revision"] += 1
        state["operations"][operation_id] = payload
        return True

    return mutate(assessment_id, change)


def update_preferences(assessment_id, revision, operation_id, budget, requires_lift):
    preferences = {key: value for key, value in
                   (("budgetInr", budget), ("requiresLift", requires_lift)) if value is not None}
    payload = {"preferences": preferences}

    def change(state):
        if operation_id in state["operations"]:
            if state["operations"][operation_id] != payload:
                raise RevisionConflict
            return False
        if state["revision"] != revision:
            raise RevisionConflict
        if all(state[key] == value for key, value in preferences.items()):
            return False
        state.update(preferences)
        state["revision"] += 1
        state["operations"][operation_id] = payload
        return True

    return mutate(assessment_id, change)


def request_review(assessment_id):
    def change(state):
        if state["review"] and state["review"]["revision"] == state["revision"]:
            return False
        result = snapshot(state)
        state["review"] = {
            "id": str(uuid4()), "revision": state["revision"],
            "openChecks": [{ "sku": sku["id"], "checks": [check["field"] for check in sku["checks"]
                            if check["status"] == "PENDING"]} for sku in result["products"]
                            if sku["status"] == "PENDING"],
        }
        return True

    return mutate(assessment_id, change)


def record_usage(assessment_id, event_id, event):
    def change(state):
        if event_id in state["usage"]:
            return False
        state["usage"][event_id] = event
        return True

    return mutate(assessment_id, change)
