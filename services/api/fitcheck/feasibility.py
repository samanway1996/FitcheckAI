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
PLACEMENT_BUFFER_MM = 20
PLACEMENT_AXES = ("width", "depth", "height")
PACKAGING_CHECKS = {"doorway", "doorway_height", "lift"}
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

    def bounds_mm(self, *, exact=False):
        if self.low is None or self.unit is None:
            return None
        factor = FACTORS[self.unit]
        low = self.low * factor
        high = (self.high or self.low) * factor
        if exact:
            return low, high
        return int(low.to_integral_value(rounding=ROUND_FLOOR)), int(high.to_integral_value(rounding=ROUND_CEILING))


def dimensional_limits(sku, placement_buffer):
    if placement_buffer is None:
        placement = sku.get("placementMm") or {}
        placement_max = sku.get("placementMaxMm") or {}
        limits = {f"placement_{axis}": (placement.get(axis), placement_max.get(axis)) for axis in PLACEMENT_AXES}
    else:
        placement = sku.get("productMm") or {}
        limits = {f"placement_{axis}": (Decimal(str(placement[axis])) + placement_buffer, None)
                  for axis in PLACEMENT_AXES if placement.get(axis) is not None}
    limits["power_distance"] = (None, (sku.get("power") or {}).get("cordLengthMm"))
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
        built_in = sku.get("formFactor") == "built-in" or sku.get("installationType") == "built-in"
        placement_buffer = None if built_in else PLACEMENT_BUFFER_MM
        limits = dimensional_limits(sku, placement_buffer)
        estimate_packaging = (sku.get("packaging") or {}).get("kind") == "estimate"
        checks = []
        for field, (group, label) in CHECKS.items():
            if (field == "lift" and not requires_lift) or (field in PLUMBING_CHECKS and sku["category"] not in PLUMBED_CATEGORIES):
                continue
            evidence = recorded.get(field)
            minimum, maximum = limits.get(field, (None, None))
            is_placement = group == "Fit"
            bounds = evidence.bounds_mm(exact=is_placement) if evidence and field in DIMENSIONS else None
            estimated = estimate_packaging and field in PACKAGING_CHECKS and minimum is not None
            estimate_status = None
            if field in DIMENSIONS:
                status, reason = dimension_status(evidence, bounds, minimum, maximum)
                if is_placement and minimum is None and maximum is None:
                    reason = "Cabinet-opening dimensions are unavailable." if built_in else "Appliance dimensions are unavailable."
            else:
                requirement = {"electrical_match": (sku.get("power") or {}).get("supply"),
                               "water_inlet": (sku.get("waterInlet") or {}).get("requirement"),
                               "drain_connection": (sku.get("drain") or {}).get("requirement")}
                if field in requirement and not requirement[field]:
                    status, reason = "PENDING", "The manufacturer requirement has not been verified."
                else:
                    status, reason = observation_status(field, evidence, requires_lift)
            if estimated:
                estimate_status = status if bounds else None
                status = "PENDING"
                reason = {
                    "PASS": "The estimated package clears this opening. Verify the boxed dimensions.",
                    "FAIL": "The estimated package exceeds this opening. Verify the boxed dimensions.",
                    "PENDING": "The measured range crosses the estimated package size. Verify both measurements.",
                    None: "Confirm the opening size to compare it with the packaging estimate.",
                }[estimate_status]
            checks.append({"field": field, "group": group, "label": label, "status": status,
                           "reason": reason,
                           "requiredMm": float(minimum) if isinstance(minimum, Decimal) else minimum,
                           "maximumMm": maximum,
                           "estimated": estimated,
                           "estimateStatus": estimate_status,
                           "boundsMm": tuple(map(float, bounds)) if is_placement and bounds else bounds})
        statuses = {item["status"] for item in checks}
        overall = "FAIL" if "FAIL" in statuses else "PENDING" if "PENDING" in statuses else "PASS"
        results.append({**sku, "status": overall, "checks": checks, "placementBufferMm": placement_buffer})
    return results


def next_check(results, reviewed, group=None):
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
                   and (group is None or check["group"] == group)
                   and not (check["estimated"] and check["boundsMm"])
                   and (check["reason"] != "The manufacturer requirement has not been verified."
                        or field.startswith("placement_") and not check["boundsMm"])]
        if pending:
            return pending[0]
    return None
