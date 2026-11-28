"""Escrow state machine mirroring programs/bountymind/src/lib.rs, rule for rule.

Used ONLY for simulated agreements (execution_mode == "simulated") and tests. It never touches
devnet agreements, never creates signatures and never moves funds. Error codes match the
program's BountyError names so behaviour can be compared one to one.
"""

from __future__ import annotations

import copy

from app.solana.layout import ZERO_HASH, EscrowState, MilestoneState

MAX_MILESTONES = 5
MAX_CRITERIA_PER_MILESTONE = 10
MIN_WINDOW_SECS = 60
MAX_WINDOW_SECS = 30 * 24 * 3600
MAX_DEADLINE_HORIZON_SECS = 5 * 365 * 24 * 3600
U64_MAX = 2**64 - 1


class RuleError(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def _require(cond: bool, code: str) -> None:
    if not cond:
        raise RuleError(code)


def _milestone(s: EscrowState, index: int) -> MilestoneState:
    _require(0 <= index < len(s.milestones), "InvalidMilestoneIndex")
    return s.milestones[index]


def _maybe_complete(s: EscrowState) -> None:
    if all(m.status in ("Paid", "Refunded") for m in s.milestones):
        s.status = "Completed"


def create_and_fund(
    *,
    actor: str,
    client: str,
    freelancer: str,
    mint: str,
    agreement_id_hex: str,
    agreement_hash: str,
    version: int,
    total_amount: int,
    review_window_secs: int,
    grace_period_secs: int,
    revision_extension_secs: int,
    milestones: list[dict],
    now: int,
) -> EscrowState:
    _require(actor == client, "Unauthorized")
    _require(freelancer != client, "SameParty")
    _require(agreement_hash != ZERO_HASH, "InvalidHash")
    _require(version >= 1, "InvalidVersion")
    for w in (review_window_secs, grace_period_secs, revision_extension_secs):
        _require(MIN_WINDOW_SECS <= w <= MAX_WINDOW_SECS, "InvalidWindow")
    _require(1 <= len(milestones) <= MAX_MILESTONES, "InvalidMilestoneCount")
    total = 0
    states = []
    for m in milestones:
        _require(m["amount"] > 0, "ZeroAmount")
        _require(m["deadline"] > now, "DeadlineInPast")
        _require(m["deadline"] <= now + MAX_DEADLINE_HORIZON_SECS, "DeadlineTooFar")
        _require(1 <= m["criteria_count"] <= MAX_CRITERIA_PER_MILESTONE, "InvalidCriteriaCount")
        total += m["amount"]
        _require(total <= U64_MAX, "Overflow")
        states.append(MilestoneState(amount=m["amount"], deadline=m["deadline"], criteria_count=m["criteria_count"]))
    _require(total == total_amount, "AmountMismatch")
    return EscrowState(
        client=client,
        freelancer=freelancer,
        mint=mint,
        agreement_id=agreement_id_hex,
        bump=0,
        status="AwaitingAcceptance",
        agreement_hash=agreement_hash,
        version=version,
        total_amount=total_amount,
        review_window_secs=review_window_secs,
        grace_period_secs=grace_period_secs,
        revision_extension_secs=revision_extension_secs,
        created_at=now,
        accepted_at=0,
        milestones=states,
    )


def apply(state: EscrowState, action: str, actor: str, now: int, **p) -> tuple[EscrowState, int]:
    """Apply an instruction to a copy of `state`.

    Returns (new_state, payout) where payout is the amount leaving the (simulated) vault.
    """
    s = copy.deepcopy(state)
    payout = 0

    if action == "accept_agreement":
        _require(actor == s.freelancer, "Unauthorized")
        _require(s.status == "AwaitingAcceptance", "InvalidEscrowStatus")
        _require(p["expected_hash"] == s.agreement_hash, "HashMismatch")
        _require(p["expected_version"] == s.version, "VersionMismatch")
        s.status = "Active"
        s.accepted_at = now

    elif action == "cancel_before_accept":
        _require(actor == s.client, "Unauthorized")
        _require(s.status == "AwaitingAcceptance", "InvalidEscrowStatus")
        payout = s.unsettled_total()
        for m in s.milestones:
            m.status = "Refunded"
        s.status = "Cancelled"

    elif action == "submit_milestone":
        _require(actor == s.freelancer, "Unauthorized")
        _require(p["submission_hash"] != ZERO_HASH, "InvalidHash")
        _require(s.status == "Active", "InvalidEscrowStatus")
        m = _milestone(s, p["index"])
        _require(m.status == "Pending", "InvalidMilestoneState")
        m.status = "Submitted"
        m.submitted_at = now
        m.submission_hash = p["submission_hash"]

    elif action == "approve_milestone":
        _require(actor == s.client, "Unauthorized")
        _require(s.status == "Active", "InvalidEscrowStatus")
        m = _milestone(s, p["index"])
        _require(m.status == "Submitted", "InvalidMilestoneState")
        m.status = "Paid"
        payout = m.amount
        _maybe_complete(s)

    elif action == "reject_milestone":
        _require(actor == s.client, "Unauthorized")
        _require(p["reason_hash"] != ZERO_HASH, "InvalidHash")
        _require(s.status == "Active", "InvalidEscrowStatus")
        m = _milestone(s, p["index"])
        _require(m.status == "Submitted", "InvalidMilestoneState")
        _require(0 <= p["criterion_index"] < m.criteria_count, "InvalidCriterion")
        _require(now <= m.submitted_at + s.review_window_secs, "ReviewWindowClosed")
        m.rejection_count += 1
        m.rejected_criterion = p["criterion_index"]
        m.rejection_reason_hash = p["reason_hash"]
        if m.rejection_count >= 2:
            m.status = "Disputed"
        else:
            m.status = "Pending"
            m.deadline = max(m.deadline, now + s.revision_extension_secs)

    elif action == "claim_after_timeout":
        _require(actor == s.freelancer, "Unauthorized")
        _require(s.status == "Active", "InvalidEscrowStatus")
        m = _milestone(s, p["index"])
        _require(m.status == "Submitted", "InvalidMilestoneState")
        _require(now > m.submitted_at + s.review_window_secs, "ReviewWindowOpen")
        m.status = "Paid"
        payout = m.amount
        _maybe_complete(s)

    elif action == "reclaim_expired":
        _require(actor == s.client, "Unauthorized")
        _require(s.status == "Active", "InvalidEscrowStatus")
        m = _milestone(s, p["index"])
        _require(m.status == "Pending", "InvalidMilestoneState")
        _require(now > m.deadline + s.grace_period_secs, "ReclaimTooEarly")
        m.status = "Refunded"
        payout = m.amount
        _maybe_complete(s)

    else:
        raise RuleError("UnknownInstruction")

    return s, payout
