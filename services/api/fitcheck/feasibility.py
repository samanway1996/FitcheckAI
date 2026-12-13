from decimal import Decimal, ROUND_CEILING, ROUND_FLOOR
from typing import Literal

from pydantic import BaseModel, Field, model_validator

DIMENSIONS = {
    "placement_width": ("Fit", "Placement width"),
    "placement_depth": ("Fit", "Placement depth"),
    "placement_height": ("Fit", "Placement height"),
    "doorway": ("Reach", "Entrance clear width"),
    "doorway_height": ("Reach", "Entrance clear height"),
    "lift": ("Reach", "Lift clear width"),
}
CHECKS = {**DIMENSIONS, "route": ("Reach", "Route geometry"),
          "power": ("Install", "Outlet readiness")}
FACTORS = {"mm": Decimal(1), "cm": Decimal(10), "m": Decimal(1000), "in": Decimal("25.4")}


class Evidence(BaseModel):
    field: Literal["placement_width", "placement_depth", "placement_height", "doorway", "doorway_height", "lift", "route", "power"]
    low: Decimal | None = Field(default=None, gt=0, le=100000, max_digits=10, decimal_places=4)
    high: Decimal | None = Field(default=None, gt=0, le=100000, max_digits=10, decimal_places=4)
    unit: Literal["mm", "cm", "m", "in"] | None = None
    observation: Literal["yes", "no", "unknown"] | None = None

    @model_validator(mode="after")
    def validate_measurement(self):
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


def evaluate(catalog, recorded, requires_lift):
    results = []
    for sku in catalog:
        route_width = sku["packagedMm"]["width"] + sku["handlingMm"]
        requirements = {
            **{f"placement_{axis}": value for axis, value in sku["placementMm"].items()},
            "doorway": route_width,
            "doorway_height": sku["packagedMm"]["height"] + sku["handlingMm"],
            "lift": route_width,
        }
        checks = []
        for field, (group, label) in CHECKS.items():
            if field == "lift" and not requires_lift:
                continue
            evidence = recorded.get(field)
            required = requirements.get(field)
            bounds = evidence.bounds_mm() if evidence and required is not None else None
            status, reason = "PENDING", "Confirm this check to continue."
            if bounds:
                low, high = bounds
                if low >= required:
                    status, reason = "PASS", "The lower bound meets the requirement."
                elif high < required:
                    status, reason = "FAIL", "Even the upper bound is below the requirement."
                else:
                    reason = "The range overlaps the requirement. Remeasure the narrowest clear point."
            elif evidence and required is not None and evidence.low is not None:
                reason = "Confirm the measurement unit."
            elif field == "route":
                if evidence and evidence.observation == "yes" and not requires_lift:
                    status, reason = "PASS", "Customer confirmed a straight, step-free route."
                else:
                    reason = "Review turns, stairs, lift cabin dimensions, and any unchecked route geometry."
            elif field == "power" and evidence:
                if evidence.observation == "yes":
                    status, reason = "PASS", "Customer reported the required outlet is available."
                elif evidence.observation == "no":
                    status, reason = "FAIL", "The required outlet is unavailable."
            checks.append({"field": field, "group": group, "label": label, "status": status,
                           "reason": reason, "requiredMm": required, "boundsMm": bounds})
        statuses = {item["status"] for item in checks}
        overall = "FAIL" if "FAIL" in statuses else "PENDING" if "PENDING" in statuses else "PASS"
        results.append({**sku, "status": overall, "checks": checks})
    return results


def next_check(results, reviewed):
    candidates = [sku for sku in results if sku["status"] == "PENDING"]
    if not candidates:
        return None
    for field in ("doorway", "lift", "doorway_height", "placement_width", "placement_depth", "placement_height", "route", "power"):
        if field in reviewed:
            continue
        pending = [check for sku in candidates for check in sku["checks"]
                   if check["field"] == field and check["status"] == "PENDING"]
        if pending:
            return pending[0]
    return None
