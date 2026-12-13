from decimal import Decimal, ROUND_CEILING, ROUND_FLOOR
from enum import StrEnum
from typing import Literal

from pydantic import BaseModel, Field, model_validator


class Category(StrEnum):
    REFRIGERATOR = "refrigerator"
    WASHING_MACHINE = "washing_machine"
    DISHWASHER = "dishwasher"
    MICROWAVE = "microwave"


DIMENSIONS = {
    "placement_width": ("Fit", "Placement width"),
    "placement_depth": ("Fit", "Placement depth"),
    "placement_height": ("Fit", "Placement height"),
    "doorway": ("Reach", "Entrance clear width"),
    "doorway_height": ("Reach", "Entrance clear height"),
    "lift": ("Reach", "Lift clear width"),
    "power_distance": ("Install", "Power cord route length"),
    "inlet_distance": ("Install", "Water inlet hose route length"),
    "drain_distance": ("Install", "Drain hose route length"),
    "drain_height": ("Install", "Drain connection height"),
}
OBSERVATIONS = {
    "route": ("Reach", "Route geometry"),
    "power": ("Install", "Outlet availability"),
    "electrical_match": ("Install", "Electrical requirements confirmed"),
    "water_inlet": ("Install", "Compatible water inlet"),
    "drain_connection": ("Install", "Compatible drain connection"),
}
CHECKS = {**DIMENSIONS, **OBSERVATIONS}
PLUMBED_CATEGORIES = {Category.WASHING_MACHINE, Category.DISHWASHER}
PLUMBING_CHECKS = {"water_inlet", "inlet_distance", "drain_connection", "drain_distance", "drain_height"}
FACTORS = {"mm": Decimal(1), "cm": Decimal(10), "m": Decimal(1000), "in": Decimal("25.4")}


class Evidence(BaseModel):
    field: str
    low: Decimal | None = Field(default=None, gt=0, le=100000, max_digits=10, decimal_places=4)
    high: Decimal | None = Field(default=None, gt=0, le=100000, max_digits=10, decimal_places=4)
    unit: Literal["mm", "cm", "m", "in"] | None = None
    observation: Literal["yes", "no", "unknown"] | None = None

    @model_validator(mode="after")
    def validate_measurement(self):
        if self.field not in CHECKS:
            raise ValueError("Unknown check")
        if self.field in DIMENSIONS:
            if self.low is None and self.high is not None:
                raise ValueError("A range needs a lower bound")
            if self.high is not None and self.high < self.low:
                raise ValueError("Upper bound must meet or exceed lower bound")
            if self.observation is not None:
                raise ValueError("Use a measurement for this check")
        elif self.low is not None or self.high is not None or self.unit is not None:
            raise ValueError("Use an observation for this check")
        return self

    def bounds_mm(self):
        if self.low is None or self.unit is None:
            return None
        factor = FACTORS[self.unit]
        low = int((self.low * factor).to_integral_value(rounding=ROUND_FLOOR))
        high = int(((self.high or self.low) * factor).to_integral_value(rounding=ROUND_CEILING))
        return low, high


def dimensional_limits(sku):
    placement = sku.get("placementMm") or {}
    placement_max = sku.get("placementMaxMm") or {}
    limits = {
        **{f"placement_{axis}": (value, placement_max.get(axis)) for axis, value in placement.items()},
        "power_distance": (None, (sku.get("power") or {}).get("cordLengthMm")),
    }
    packaged = sku.get("packagedMm")
    if packaged:
        handling = sku.get("handlingMm", 0)
        limits.update({
            "doorway": (packaged["width"] + handling, None),
            "doorway_height": (packaged["height"] + handling, None),
            "lift": (packaged["width"] + handling, None),
        })
    if sku["category"] in PLUMBED_CATEGORIES:
        drain = sku.get("drain") or {}
        inlet = sku.get("waterInlet") or {}
        height = drain.get("heightMm") or {}
        limits.update({
            "inlet_distance": (None, inlet.get("hoseLengthMm")),
            "drain_distance": (None, drain.get("hoseLengthMm")),
            "drain_height": (height.get("min"), height.get("max")),
        })
    return limits


def dimension_status(evidence, bounds, minimum, maximum):
    if minimum is None and maximum is None:
        return "PENDING", "The manufacturer requirement has not been verified."
    if not bounds:
        return "PENDING", "Confirm the measurement unit." if evidence and evidence.low is not None else "Confirm this measurement to continue."
    low, high = bounds
    if minimum is not None and high < minimum:
        return "FAIL", "Even the upper bound is below the requirement."
    if maximum is not None and low > maximum:
        return "FAIL", "Even the lower bound exceeds the available length or height limit."
    if (minimum is None or low >= minimum) and (maximum is None or high <= maximum):
        if maximum is None:
            return "PASS", "The lower bound meets the requirement."
        return "PASS", "The confirmed range stays within the allowed limit."
    return "PENDING", "The range overlaps the requirement. Confirm a narrower measurement."


def observation_status(field, evidence, requires_lift):
    observation = evidence.observation if evidence else None
    if field == "route":
        if observation == "yes" and not requires_lift:
            return "PASS", "Customer confirmed a straight, step-free route."
        return "PENDING", "Review turns, stairs, lift cabin dimensions, and any unchecked route geometry."
    if observation == "yes":
        return "PASS", "The customer confirmed this requirement."
    if observation == "no":
        return "FAIL", "The customer confirmed this requirement is not met."
    if field == "electrical_match":
        return "PENDING", "Confirm the supply matches this model from its manual and a verified outlet assessment."
    return "PENDING", "Confirm this check to continue."


def evaluate(catalog, recorded, requires_lift):
    results = []
    for sku in catalog:
        limits = dimensional_limits(sku)
        checks = []
        for field, (group, label) in CHECKS.items():
            if (field == "lift" and not requires_lift) or (field in PLUMBING_CHECKS and sku["category"] not in PLUMBED_CATEGORIES):
                continue
            evidence = recorded.get(field)
            minimum, maximum = limits.get(field, (None, None))
            bounds = evidence.bounds_mm() if evidence and field in DIMENSIONS else None
            if field in DIMENSIONS:
                status, reason = dimension_status(evidence, bounds, minimum, maximum)
                if field.startswith("placement_") and minimum is None and maximum is None and bounds:
                    body_size = (sku.get("productMm") or {}).get(field.removeprefix("placement_"))
                    if body_size is not None and bounds[1] < body_size:
                        status, reason = "FAIL", "Even the upper bound is smaller than the appliance body."
            else:
                requirement = {"electrical_match": (sku.get("power") or {}).get("supply"),
                               "water_inlet": (sku.get("waterInlet") or {}).get("requirement"),
                               "drain_connection": (sku.get("drain") or {}).get("requirement")}
                if field in requirement and not requirement[field]:
                    status, reason = "PENDING", "The manufacturer requirement has not been verified."
                else:
                    status, reason = observation_status(field, evidence, requires_lift)
            checks.append({"field": field, "group": group, "label": label, "status": status,
                           "reason": reason, "requiredMm": minimum, "maximumMm": maximum, "boundsMm": bounds})
        statuses = {item["status"] for item in checks}
        overall = "FAIL" if "FAIL" in statuses else "PENDING" if "PENDING" in statuses else "PASS"
        results.append({**sku, "status": overall, "checks": checks})
    return results


def next_check(results, reviewed):
    candidates = [sku for sku in results if sku["status"] == "PENDING"]
    if not candidates:
        return None
    for field in ("doorway", "lift", "doorway_height", "placement_width", "placement_depth",
                  "placement_height", "route", "power", "power_distance", "electrical_match",
                  "water_inlet", "inlet_distance", "drain_connection", "drain_distance", "drain_height"):
        if field in reviewed:
            continue
        pending = [check for sku in candidates for check in sku["checks"]
                   if check["field"] == field and check["status"] == "PENDING"
                   and (check["reason"] != "The manufacturer requirement has not been verified."
                        or field.startswith("placement_") and not check["boundsMm"])]
        if pending:
            return pending[0]
    return None
