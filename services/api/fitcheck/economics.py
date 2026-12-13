from decimal import Decimal
from typing import Annotated
from uuid import UUID

from pydantic import BaseModel, Field, model_validator

Nonnegative = Annotated[float, Field(ge=0, le=1000000, allow_inf_nan=False)]
Percentage = Annotated[float, Field(ge=0, le=100, allow_inf_nan=False)]

# USD per million tokens. Rate card for the Gemini Developer API.
LIVE_RATES = {
    "input": {"TEXT": "0.75", "AUDIO": "3", "IMAGE": "1", "VIDEO": "1"},
    "output": {"TEXT": "4.50", "AUDIO": "12"},
}
RATES = {"gemini-3.8-live": LIVE_RATES, "gemini-4-live": LIVE_RATES}


class Assumptions(BaseModel):
    attempts_per_order: Nonnegative = 1.25
    attempt_cost_inr: Nonnegative = 8
    review_percent: Percentage = 5
    review_cost_inr: Nonnegative = 100
    baseline_percent: Percentage = 4
    projected_percent: Percentage = 2.5
    incident_cost_inr: Nonnegative = 1600


class Usage(BaseModel):
    rehearsal_id: UUID | None = None
    model: str = Field(min_length=1, max_length=80)
    promptTokensDetails: list[dict] = Field(default_factory=list, max_length=20)
    responseTokensDetails: list[dict] = Field(default_factory=list, max_length=20)
    thoughtsTokenCount: int = Field(default=0, ge=0, le=1000000)

    @model_validator(mode="after")
    def validate_details(self):
        for item in [*self.promptTokensDetails, *self.responseTokensDetails]:
            count = item.get("tokenCount")
            if not isinstance(count, int) or not 0 <= count <= 1000000:
                raise ValueError("Invalid token count")
            if not isinstance(item.get("modality"), str):
                raise ValueError("Invalid usage modality")
        return self


def project(values):
    cost = values.attempts_per_order * values.attempt_cost_inr + (
        values.review_percent / 100 * values.review_cost_inr
    )
    savings = (values.baseline_percent - values.projected_percent) / 100 * values.incident_cost_inr
    return {"costPerOrder": cost, "savingsPerOrder": savings, "netPerOrder": savings - cost,
            "breakEvenPoints": 100 * cost / values.incident_cost_inr if values.incident_cost_inr else None}


def estimate(events, inr_per_usd):
    cost = Decimal(0)
    priced, unpriced = 0, 0
    for event in events:
        rates = RATES.get(event["model"])
        inputs = event["promptTokensDetails"]
        outputs = event["responseTokensDetails"]
        if not rates or not inputs or not outputs or any(
            item["modality"] not in rates[direction]
            for direction, details in (("input", inputs), ("output", outputs))
            for item in details
        ):
            unpriced += 1
            continue
        priced += 1
        for direction, details in (("input", inputs), ("output", outputs)):
            cost += sum(Decimal(rates[direction][item["modality"]]) * item["tokenCount"]
                        for item in details)
        cost += Decimal(rates["output"]["TEXT"]) * event["thoughtsTokenCount"]
    return {"estimatedUsd": float(cost / 1000000) if priced else None,
            "estimatedInr": float(cost * inr_per_usd / 1000000) if priced and inr_per_usd else None,
            "pricedTurns": priced, "unpricedTurns": unpriced, "rateCardDate": "2026-12-12"}
