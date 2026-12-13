import json
import os
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

from .feasibility import PLUMBED_CATEGORIES, PLUMBING_CHECKS, Category, Evidence, evaluate, next_check

ROOT = Path(__file__).resolve().parents[3]
CATALOG = [sku for name in ("demo.json", "manufacturer.json")
           for sku in json.loads((ROOT / "data/catalog" / name).read_text())]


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
    category = state.get("category", Category.REFRIGERATOR)
    door_style = state.get("doorStyle")
    form_factor = state.get("formFactor")
    catalog = [sku for sku in CATALOG
               if sku["category"] == category
               and (sku["price"] is None or sku["price"] <= state["budgetInr"])
               and (category != Category.REFRIGERATOR or door_style is None or sku.get("doorStyle") == door_style)
               and (form_factor is None or sku.get("formFactor") == form_factor
                    or form_factor == "built-in" and sku.get("installationType") == "built-in")]
    evidence = {field: Evidence.model_validate(item) for field, item in state["confirmed"].items()}
    products = evaluate(catalog, evidence, state["requiresLift"])
    return {key: value for key, value in state.items() if key not in {"operations", "siteEvidence"}} | {
        "category": category,
        "doorStyle": door_style,
        "formFactor": form_factor,
        "products": products,
        "nextCheck": next_check(products, state["skipped"]),
        "walkthroughChecks": {
            "delivery": next_check(products, state["skipped"], group="Reach"),
            "installation": next_check(products, state["skipped"], group="Install"),
        },
    }


def create(budget, requires_lift, order_id, category, door_style, form_factor=None):
    state = {
        "id": str(uuid4()), "orderId": order_id, "revision": 0, "budgetInr": budget,
        "requiresLift": requires_lift, "category": category, "doorStyle": door_style,
        "formFactor": form_factor, "confirmed": {}, "skipped": [],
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
    value = evidence.model_dump(mode="json") if evidence else None
    return save_evidence(assessment_id, revision, operation_id, {field: value}, {"field": field, "evidence": value})


def confirm_placement(assessment_id, revision, operation_id, evidence):
    values = {item.field: item.model_dump(mode="json") for item in evidence}
    return save_evidence(assessment_id, revision, operation_id, values, {"placements": values})


def save_evidence(assessment_id, revision, operation_id, values, payload):
    def change(state):
        if operation_id in state["operations"]:
            if state["operations"][operation_id] != payload:
                raise RevisionConflict
            return False
        if state["revision"] != revision:
            raise RevisionConflict
        skipped = set(state["skipped"])
        for field, value in values.items():
            if ((field == "lift" and not state["requiresLift"])
                    or (field in PLUMBING_CHECKS and state.get("category") not in PLUMBED_CATEGORIES)):
                raise RevisionConflict
            if value:
                state["confirmed"][field] = value
                skipped.discard(field)
            else:
                state["confirmed"].pop(field, None)
                skipped.add(field)
        state["skipped"] = sorted(skipped)
        state["revision"] += 1
        state["operations"][operation_id] = payload
        return True

    return mutate(assessment_id, change)


def update_preferences(assessment_id, revision, operation_id, budget, requires_lift, category, door_style, form_factor=None):
    preferences = {key: value for key, value in
                   (("budgetInr", budget), ("requiresLift", requires_lift),
                    ("category", category), ("doorStyle", door_style), ("formFactor", form_factor)) if value is not None}
    if door_style == "any":
        preferences["doorStyle"] = None
    if form_factor == "any":
        preferences["formFactor"] = None
    payload = {"preferences": preferences}

    def change(state):
        if operation_id in state["operations"]:
            if state["operations"][operation_id] != payload:
                raise RevisionConflict
            return False
        if state["revision"] != revision:
            raise RevisionConflict
        if all(state.get(key) == value for key, value in preferences.items()):
            return False
        prior_category = state.get("category", Category.REFRIGERATOR)
        next_category = preferences.get("category", prior_category)
        if "formFactor" in preferences and preferences["formFactor"] is not None and "doorStyle" not in preferences:
            state["doorStyle"] = None
        if "doorStyle" in preferences and preferences["doorStyle"] is not None and "formFactor" not in preferences:
            state["formFactor"] = None
        if next_category != prior_category:
            state["formFactor"] = None
            sites = state.setdefault("siteEvidence", {})
            sites[prior_category] = {key: state[key] for key in ("confirmed", "skipped", "review")}
            state.update(sites.pop(next_category, {"confirmed": {}, "skipped": [], "review": None}))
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
