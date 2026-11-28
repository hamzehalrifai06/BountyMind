"""Agreement document schema (version 1).

This is the exact structure that is canonicalized and hashed (see app/canonical.py).
The TypeScript mirror is apps/web/src/lib/agreement.ts. Change both together, bump
schema_version, and regenerate packages/shared/agreement.schema.json.
"""

from __future__ import annotations

import time
from typing import Annotated, Literal

import base58
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator, model_validator

MAX_MILESTONES = 5
MIN_WINDOW_SECS = 60
U64_MAX = 2**64 - 1
TOKEN_DECIMALS = 6

# Confirmed product timing. "demo" is only for the Devnet demonstration.
TIMING_PRESETS: dict[str, dict[str, int]] = {
    "standard": {
        "review_window_secs": 96 * 3600,
        "grace_period_secs": 72 * 3600,
        "revision_extension_secs": 72 * 3600,
    },
    "demo": {
        "review_window_secs": 120,
        "grace_period_secs": 120,
        "revision_extension_secs": 120,
    },
}

ShortText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
LongText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)]
CriterionId = Annotated[str, StringConstraints(pattern=r"^m[0-4]-c[0-9]{1,2}$")]
AmountStr = Annotated[str, StringConstraints(pattern=r"^[1-9][0-9]{0,19}$")]


def is_valid_pubkey(value: str) -> bool:
    try:
        return len(base58.b58decode(value)) == 32
    except ValueError:
        return False


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class AcceptanceCriterion(_Strict):
    id: CriterionId
    text: LongText


class Milestone(_Strict):
    index: int = Field(ge=0, lt=MAX_MILESTONES)
    title: ShortText
    description: LongText
    amount: AmountStr
    deadline: int = Field(gt=0, lt=2**53)
    deliverables: list[LongText] = Field(min_length=1, max_length=10)
    acceptance_criteria: list[AcceptanceCriterion] = Field(min_length=1, max_length=10)

    @field_validator("amount")
    @classmethod
    def amount_fits_u64(cls, v: str) -> str:
        if int(v) > U64_MAX:
            raise ValueError("amount exceeds u64")
        return v

    @model_validator(mode="after")
    def criterion_ids_match_milestone(self) -> "Milestone":
        for c in self.acceptance_criteria:
            if not c.id.startswith(f"m{self.index}-"):
                raise ValueError(f"criterion {c.id} does not belong to milestone {self.index}")
        return self


class AgreementDocument(_Strict):
    schema_version: Literal["1"]
    agreement_id: Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")]
    version: int = Field(ge=1, le=65535)
    network: Literal["devnet"]
    title: ShortText
    summary: LongText
    client_wallet: str
    freelancer_wallet: str
    mint: str
    decimals: Literal[6]
    total_amount: AmountStr
    timing_mode: Literal["standard", "demo"]
    review_window_secs: int
    grace_period_secs: int
    revision_extension_secs: int
    scope: list[LongText] = Field(min_length=1, max_length=20)
    exclusions: list[LongText] = Field(min_length=0, max_length=20)
    milestones: list[Milestone] = Field(min_length=1, max_length=MAX_MILESTONES)

    @field_validator("client_wallet", "freelancer_wallet", "mint")
    @classmethod
    def valid_pubkey(cls, v: str) -> str:
        if not is_valid_pubkey(v):
            raise ValueError("not a valid base58 Solana public key")
        return v

    @model_validator(mode="after")
    def business_rules(self) -> "AgreementDocument":
        if self.client_wallet == self.freelancer_wallet:
            raise ValueError("client and freelancer must be different wallets")

        for i, m in enumerate(self.milestones):
            if m.index != i:
                raise ValueError("milestone indexes must be 0..n-1 in order")

        total = sum(int(m.amount) for m in self.milestones)
        if total > U64_MAX:
            raise ValueError("total exceeds u64")
        if total != int(self.total_amount):
            raise ValueError("milestone amounts must sum exactly to total_amount")

        windows = (self.review_window_secs, self.grace_period_secs, self.revision_extension_secs)
        if any(w < MIN_WINDOW_SECS for w in windows):
            raise ValueError(f"time windows must be at least {MIN_WINDOW_SECS} seconds")
        preset = TIMING_PRESETS[self.timing_mode]
        if (
            self.review_window_secs != preset["review_window_secs"]
            or self.grace_period_secs != preset["grace_period_secs"]
            or self.revision_extension_secs != preset["revision_extension_secs"]
        ):
            raise ValueError(f"time windows must match the '{self.timing_mode}' preset")

        ids = [c.id for m in self.milestones for c in m.acceptance_criteria]
        if len(ids) != len(set(ids)):
            raise ValueError("acceptance criterion ids must be unique")
        return self

    def to_hashable(self) -> dict:
        """The exact JSON object that is canonicalized and hashed."""
        return self.model_dump(mode="json")


def check_ready_to_fund(doc: AgreementDocument, now: int | None = None) -> list[str]:
    """Extra checks applied only when an agreement is about to be funded."""
    now = int(time.time()) if now is None else now
    problems = []
    for m in doc.milestones:
        if m.deadline <= now:
            problems.append(f"milestone {m.index} deadline is in the past")
    return problems
