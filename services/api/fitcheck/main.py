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
from pydantic import BaseModel, Field, model_validator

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
    evidence: Evidence | list[Evidence]

    @model_validator(mode="after")
    def validate_batch(self):
        if isinstance(self.evidence, list):
            fields = {item.field for item in self.evidence}
            if (not 1 <= len(self.evidence) <= 3 or len(fields) != len(self.evidence)
                    or any(not item.field.startswith("placement_") or item.bounds_mm() is None
                           for item in self.evidence)):
                raise ValueError("Provide one measurement with a unit per placement axis")
        return self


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
    if isinstance(body.evidence, list):
        return store.confirm_placement(str(assessment_id), body.revision, str(body.operation_id), body.evidence)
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
and style preferences. Ask one short question at a time. First collect and confirm
placement width, depth and height; follow the app's next field. If the user
gives multiple placement dimensions in one reply, use propose_placement once
with every dimension they stated, read the whole set back, and wait for one yes.
For a single placement dimension use propose_measurement unless the app has already
displayed that measurement for confirmation. The app independently records clear
placement values from the final transcript. Listen for its saved-status update.
Before all three
are confirmed, do not show, name or recommend any models, even when asked.
After showing options, offer to check the delivery route if the app says
offerRoute. The app displays the offer and captures permission, so ask in the
user's language and wait for its decision. When the app gives the next prompt
after approval, ask it immediately. Permission is not a route measurement.
Wait for app approval before asking about the
doorway, lift, steps or route, or saving lift preferences. If the user declines,
continue without route questions unless they explicitly ask to check the route.
Give priority to the app's next question or field over earlier conversation. Use camera frames
for visible context only. Never guess measurements, wiring or plumbing safety.
Use propose_measurement for stated values with units, and propose_observation for
reported installation evidence. Read it back and wait for a clear yes; the app
confirms it. Repeat for corrections. Use the backend's verdicts and next check.
When needed, use show_product for one model's specifications, get_assessment for
a shortlist. Explain freestanding placement results using the app's 2 cm total
buffer per dimension. Use cabinet-opening dimensions for built-in models.
Estimated packaging may illustrate a possible route problem, but final delivery
checks stay pending until boxed dimensions are verified. Identify list prices as
references, and report unverified electrical or plumbing values as unknown.
Use measured cord/hose paths; ask about the model's manual for hookup approval.
Allow language switches, interruptions and skips. Use show_summary for final
recommendations and read the app's result. Recommend only verified models.
When the result is pending, explain that listed models still need checks.
Never recommend a model with a failed check, even if its placement passes.
With no match, say so. Request staff review only when asked.
Keep answers to one or two sentences."""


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
            {"name": "propose_placement", "behavior": "BLOCKING",
             "description": "Propose every explicitly stated placement measurement in one confirmation. Include only supplied axes.",
             "parameters": {"type": "OBJECT", "properties": {"measurements": {"type": "ARRAY", "items": {
                 "type": "OBJECT", "properties": {
                     "field": {"type": "STRING", "enum": ["placement_width", "placement_depth", "placement_height"]},
                     "low": {"type": "NUMBER"}, "high": {"type": "NUMBER"},
                     "unit": {"type": "STRING", "enum": ["mm", "cm", "m", "in"]}},
                 "required": ["field", "low", "unit"]}}}, "required": ["measurements"]}},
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
