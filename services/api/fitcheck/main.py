import os
import secrets
from decimal import Decimal
from pathlib import Path
from typing import Literal
from uuid import UUID

import httpx
from fastapi import FastAPI, Header, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import store
from .economics import Assumptions, Usage, estimate, project
from .feasibility import CHECKS, DIMENSIONS, OBSERVATIONS, Category, Evidence

app = FastAPI(title="FitCheck AI")


DoorStyle = Literal["single", "double", "side-by-side", "french", "multi-door", "any"]
FormFactor = Literal["compact", "single-door", "top-freezer", "bottom-freezer", "side-by-side",
                     "french-door", "multi-door", "top-load", "front-load", "twin-tub", "washer-dryer",
                     "freestanding", "built-in", "slimline", "countertop", "solo", "grill",
                     "convection", "any"]


class NewAssessment(BaseModel):
    budget_inr: int = Field(default=50000, gt=0, le=10000000)
    requires_lift: bool = True
    order_id: str | None = Field(default=None, max_length=80)
    category: Category = Category.REFRIGERATOR
    door_style: DoorStyle | None = None
    form_factor: FormFactor | None = None


class Preferences(BaseModel):
    revision: int = Field(ge=0)
    operation_id: UUID
    budget_inr: int | None = Field(default=None, gt=0, le=10000000)
    requires_lift: bool | None = None
    category: Category | None = None
    door_style: DoorStyle | None = None
    form_factor: FormFactor | None = None


class LiveResume(BaseModel):
    handle: str | None = Field(default=None, min_length=1, max_length=4096)


class Confirmation(BaseModel):
    revision: int = Field(ge=0)
    operation_id: UUID
    evidence: Evidence


class Skip(BaseModel):
    revision: int = Field(ge=0)
    operation_id: UUID


@app.exception_handler(store.MissingAssessment)
async def missing_assessment(_request: Request, _error: Exception):
    return JSONResponse(status_code=404, content={"detail": "Assessment not found."})


@app.exception_handler(store.RevisionConflict)
async def revision_conflict(_request: Request, _error: Exception):
    return JSONResponse(status_code=409, content={"detail": "This assessment changed. Review the latest values."})


@app.get("/api/health")
def health():
    access = os.getenv("FITCHECK_LIVE_ACCESS_CODE", "").strip()
    required = bool(access or os.getenv("K_SERVICE") or os.getenv("FITCHECK_ENV") == "production")
    return {"status": "ok", "liveConfigured": bool(os.getenv("GEMINI_API_KEY", "").strip()) and (not required or bool(access)),
            "accessCodeRequired": required}


@app.post("/api/assessments", status_code=201)
def create(body: NewAssessment):
    door_style = None if body.door_style == "any" else body.door_style
    return store.create(body.budget_inr, body.requires_lift, body.order_id, body.category, door_style, None if body.form_factor == "any" else body.form_factor)


@app.get("/api/assessments/{assessment_id}")
def read(assessment_id: UUID):
    return store.read(str(assessment_id))


@app.patch("/api/assessments/{assessment_id}/preferences")
def preferences(assessment_id: UUID, body: Preferences):
    return store.update_preferences(str(assessment_id), body.revision, str(body.operation_id),
                                    body.budget_inr, body.requires_lift, body.category, body.door_style, body.form_factor)


@app.post("/api/assessments/{assessment_id}/confirm")
def confirm(assessment_id: UUID, body: Confirmation):
    return store.confirm(str(assessment_id), body.revision, str(body.operation_id),
                         body.evidence.field, body.evidence)


@app.post("/api/assessments/{assessment_id}/skip/{field}")
def skip(assessment_id: UUID, field: str, body: Skip):
    if field not in CHECKS:
        raise HTTPException(422, "Unknown check.")
    return store.confirm(str(assessment_id), body.revision, str(body.operation_id), field, None)


@app.post("/api/assessments/{assessment_id}/review")
def review(assessment_id: UUID):
    return store.request_review(str(assessment_id))


@app.post("/api/economics")
def economics(body: Assumptions):
    return project(body)


@app.put("/api/assessments/{assessment_id}/usage/{event_id}")
def usage(assessment_id: UUID, event_id: UUID, body: Usage):
    state = store.record_usage(str(assessment_id), str(event_id), body.model_dump(mode="json"))
    return estimate(state["usage"].values(), Decimal(os.getenv("FITCHECK_INR_PER_USD") or "0"))


@app.get("/api/assessments/{assessment_id}/cost")
def cost(assessment_id: UUID, rehearsal_id: UUID | None = None):
    state = store.read(str(assessment_id))
    events = state["usage"].values()
    if rehearsal_id:
        events = (event for event in events if event.get("rehearsal_id") == str(rehearsal_id))
    return estimate(events, Decimal(os.getenv("FITCHECK_INR_PER_USD") or "0"))


SYSTEM_INSTRUCTION = """You are FitCheck, an appliance fit guide. Support refrigerators,
washing machines, dishwashers and microwave ovens. Save explicit category, budget,
style and lift preferences. Ask one short question at a time. Use camera frames
for visible context only. Never guess measurements, wiring or plumbing safety.
Use propose_measurement for stated values with units, and propose_observation for
reported installation evidence. Read it back and wait for a clear yes; the app
confirms it. Repeat for corrections. Use the backend's verdicts and next check.
When needed, use show_product for one model's specifications, get_assessment for
a shortlist. Unknown dimensions, clearances, prices and requirements stay unknown.
Use measured cord/hose paths; ask about the model's manual for hookup approval.
Allow language switches, interruptions and skips. Show a summary on request, and
request staff review only when asked. Keep answers to one or two sentences."""


def require_live_access(supplied):
    access = os.getenv("FITCHECK_LIVE_ACCESS_CODE", "").strip()
    if (os.getenv("K_SERVICE") or os.getenv("FITCHECK_ENV") == "production") and not access:
        raise HTTPException(503, "Configure a live access code for hosted deployments.")
    if access and not secrets.compare_digest(access.encode(), supplied.encode()):
        raise HTTPException(403, "The live access code is missing or invalid.")


@app.post("/api/live/access")
def live_access(x_fitcheck_access: str = Header(default="")):
    require_live_access(x_fitcheck_access)
    return {"ok": True}


@app.post("/api/live/token")
async def live_token(response: Response, body: LiveResume | None = None, x_fitcheck_access: str = Header(default="")):
    require_live_access(x_fitcheck_access)
    key = os.getenv("GEMINI_API_KEY", "").strip()
    if not key:
        raise HTTPException(503, "Voice chat is unavailable until GEMINI_API_KEY is configured. You can still type.")
    setup = {
        "model": "models/" + (os.getenv("FITCHECK_LIVE_MODEL") or "gemini-3.8-live"),
        "generationConfig": {"responseModalities": ["AUDIO"]},
        "systemInstruction": {"parts": [{"text": SYSTEM_INSTRUCTION}]},
        "inputAudioTranscription": {},
        "outputAudioTranscription": {},
        "realtimeInputConfig": {"turnCoverage": "TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO"},
        "contextWindowCompression": {"triggerTokens": 14000, "slidingWindow": {"targetTokens": 7000}},
        "sessionResumption": {"handle": body.handle} if body and body.handle else {},
        "tools": [{"functionDeclarations": [
            {"name": "propose_measurement", "behavior": "BLOCKING",
             "description": "Prepare a user-confirmation card for a measurement the customer stated.",
             "parameters": {"type": "OBJECT", "properties": {
                 "field": {"type": "STRING", "enum": list(DIMENSIONS)},
                 "low": {"type": "NUMBER"}, "high": {"type": "NUMBER"},
                 "unit": {"type": "STRING", "enum": ["mm", "cm", "m", "in"]}},
                 "required": ["field", "low", "unit"]}},
            {"name": "propose_observation", "behavior": "BLOCKING",
             "description": "Present customer-confirmed route, outlet, electrical, water inlet, or drain evidence for readback.",
             "parameters": {"type": "OBJECT", "properties": {
                 "field": {"type": "STRING", "enum": list(OBSERVATIONS)},
                 "observation": {"type": "STRING", "enum": ["yes", "no", "unknown"]}},
                 "required": ["field", "observation"]}},
            {"name": "get_assessment", "behavior": "BLOCKING",
             "description": "Read the current backend rule decisions and next check."},
            {"name": "update_preferences", "behavior": "BLOCKING",
             "description": "Save the explicit category, shopping budget, refrigerator door style, or lift usage.",
             "parameters": {"type": "OBJECT", "properties": {
                 "budget_inr": {"type": "INTEGER"}, "requires_lift": {"type": "BOOLEAN"},
                 "category": {"type": "STRING", "enum": list(Category)},
                 "door_style": {"type": "STRING", "enum": list(DoorStyle.__args__)},
                 "form_factor": {"type": "STRING", "enum": list(FormFactor.__args__)}}}},
            {"name": "show_product", "behavior": "BLOCKING",
             "description": "Expand the product the customer named or selected.",
             "parameters": {"type": "OBJECT", "properties": {"sku": {"type": "STRING"}},
                            "required": ["sku"]}},
            {"name": "skip_check", "behavior": "BLOCKING",
             "description": "Keep the current check pending when the customer asks to move on."},
            {"name": "show_summary", "behavior": "BLOCKING",
             "description": "Show the current delivery readiness summary in the conversation."},
            {"name": "request_review", "behavior": "BLOCKING",
             "description": "Save a staff review request after the customer explicitly asks."},
        ]}],
    }
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            token = await client.post("https://generativelanguage.googleapis.com/v1beta/auth_tokens",
                                      headers={"x-goog-api-key": key},
                                      json={"uses": 1, "bidiGenerateContentSetup": setup})
            token.raise_for_status()
            name = token.json()["name"]
    except (httpx.HTTPError, KeyError, ValueError):
        raise HTTPException(502, "Gemini could not issue a Live token. Check the API key and model.") from None
    response.headers["Cache-Control"] = "no-store"
    return {"token": name, "setup": setup}


WEB = Path(os.getenv("FITCHECK_WEB_DIST", str(store.ROOT / "apps/web/dist")))
if WEB.is_dir():
    app.mount("/", StaticFiles(directory=WEB, html=True), name="web")
