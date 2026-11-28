"""Binary layout of the BountyMind Anchor program (programs/bountymind/src/lib.rs).

Twin of apps/web/src/lib/program.ts. Used by the transaction verifier to decode instruction
data and Escrow accounts, and by tests and the simulator to build realistic data.
"""

from __future__ import annotations

import hashlib
import struct
from dataclasses import dataclass, field
from typing import Any

from app.solana.pda import b58decode32, b58encode

INSTRUCTIONS = (
    "create_and_fund",
    "accept_agreement",
    "cancel_before_accept",
    "submit_milestone",
    "approve_milestone",
    "reject_milestone",
    "claim_after_timeout",
    "reclaim_expired",
)


def _disc(prefix: str, name: str) -> bytes:
    return hashlib.sha256(f"{prefix}:{name}".encode()).digest()[:8]


DISCRIMINATORS: dict[str, bytes] = {name: _disc("global", name) for name in INSTRUCTIONS}
BY_DISCRIMINATOR: dict[bytes, str] = {v: k for k, v in DISCRIMINATORS.items()}
ESCROW_DISCRIMINATOR = _disc("account", "Escrow")
ESCROW_ACCOUNT_SIZE = 665
MILESTONE_SIZE = 92
MAX_MILESTONES = 5
ZERO_HASH = "00" * 32

ESCROW_STATUSES = ("AwaitingAcceptance", "Active", "Completed", "Cancelled")
MILESTONE_STATUSES = ("Pending", "Submitted", "Paid", "Refunded", "Disputed")

# Account order of each instruction (Rust Accounts struct field order).
ACCOUNTS: dict[str, tuple[str, ...]] = {
    "create_and_fund": (
        "client", "mint", "escrow", "vault", "client_token",
        "token_program", "associated_token_program", "system_program",
    ),
    "accept_agreement": ("freelancer", "escrow"),
    "submit_milestone": ("freelancer", "escrow"),
    "reject_milestone": ("client", "escrow"),
    "cancel_before_accept": ("client", "escrow", "mint", "vault", "client_token", "token_program"),
    "reclaim_expired": ("client", "escrow", "mint", "vault", "client_token", "token_program"),
    "approve_milestone": ("signer", "escrow", "mint", "vault", "freelancer_token", "token_program"),
    "claim_after_timeout": ("signer", "escrow", "mint", "vault", "freelancer_token", "token_program"),
}


class LayoutError(ValueError):
    pass


class _Reader:
    def __init__(self, data: bytes, offset: int = 0):
        self.data = data
        self.o = offset

    def take(self, n: int) -> bytes:
        if self.o + n > len(self.data):
            raise LayoutError("unexpected end of data")
        out = self.data[self.o : self.o + n]
        self.o += n
        return out

    def u8(self) -> int:
        return self.take(1)[0]

    def u16(self) -> int:
        return struct.unpack("<H", self.take(2))[0]

    def u32(self) -> int:
        return struct.unpack("<I", self.take(4))[0]

    def u64(self) -> int:
        return struct.unpack("<Q", self.take(8))[0]

    def i64(self) -> int:
        return struct.unpack("<q", self.take(8))[0]

    def pubkey(self) -> str:
        return b58encode(self.take(32))

    def done(self) -> None:
        if self.o != len(self.data):
            raise LayoutError("trailing bytes in instruction data")


# ---- Instructions -------------------------------------------------------------------------


def decode_instruction(data: bytes) -> tuple[str, dict[str, Any]]:
    if len(data) < 8 or data[:8] not in BY_DISCRIMINATOR:
        raise LayoutError("unknown instruction discriminator")
    name = BY_DISCRIMINATOR[data[:8]]
    r = _Reader(data, 8)
    args: dict[str, Any]
    if name == "create_and_fund":
        args = {
            "agreement_id": r.take(16).hex(),
            "agreement_hash": r.take(32).hex(),
            "version": r.u16(),
            "freelancer": r.pubkey(),
            "total_amount": r.u64(),
            "review_window_secs": r.i64(),
            "grace_period_secs": r.i64(),
            "revision_extension_secs": r.i64(),
        }
        count = r.u32()
        if count > MAX_MILESTONES:
            raise LayoutError("too many milestones")
        args["milestones"] = [
            {"amount": r.u64(), "deadline": r.i64(), "criteria_count": r.u8()} for _ in range(count)
        ]
    elif name == "accept_agreement":
        args = {"expected_hash": r.take(32).hex(), "expected_version": r.u16()}
    elif name == "cancel_before_accept":
        args = {}
    elif name == "submit_milestone":
        args = {"index": r.u8(), "submission_hash": r.take(32).hex()}
    elif name == "reject_milestone":
        args = {"index": r.u8(), "criterion_index": r.u8(), "reason_hash": r.take(32).hex()}
    else:  # approve_milestone, claim_after_timeout, reclaim_expired
        args = {"index": r.u8()}
    r.done()
    return name, args


def encode_instruction(name: str, args: dict[str, Any]) -> bytes:
    out = bytearray(DISCRIMINATORS[name])
    if name == "create_and_fund":
        out += bytes.fromhex(args["agreement_id"])
        out += bytes.fromhex(args["agreement_hash"])
        out += struct.pack("<H", args["version"])
        out += b58decode32(args["freelancer"])
        out += struct.pack(
            "<Qqqq",
            args["total_amount"],
            args["review_window_secs"],
            args["grace_period_secs"],
            args["revision_extension_secs"],
        )
        out += struct.pack("<I", len(args["milestones"]))
        for m in args["milestones"]:
            out += struct.pack("<QqB", m["amount"], m["deadline"], m["criteria_count"])
    elif name == "accept_agreement":
        out += bytes.fromhex(args["expected_hash"]) + struct.pack("<H", args["expected_version"])
    elif name == "submit_milestone":
        out += bytes([args["index"]]) + bytes.fromhex(args["submission_hash"])
    elif name == "reject_milestone":
        out += bytes([args["index"], args["criterion_index"]]) + bytes.fromhex(args["reason_hash"])
    elif name in ("approve_milestone", "claim_after_timeout", "reclaim_expired"):
        out += bytes([args["index"]])
    return bytes(out)


# ---- Escrow account -----------------------------------------------------------------------


@dataclass
class MilestoneState:
    amount: int
    deadline: int
    status: str = "Pending"
    criteria_count: int = 1
    submitted_at: int = 0
    submission_hash: str = ZERO_HASH
    rejection_count: int = 0
    rejected_criterion: int = 0
    rejection_reason_hash: str = ZERO_HASH


@dataclass
class EscrowState:
    client: str
    freelancer: str
    mint: str
    agreement_id: str  # hex, 16 bytes
    bump: int
    status: str
    agreement_hash: str
    version: int
    total_amount: int
    review_window_secs: int
    grace_period_secs: int
    revision_extension_secs: int
    created_at: int
    accepted_at: int
    milestones: list[MilestoneState] = field(default_factory=list)

    def unsettled_total(self) -> int:
        return sum(m.amount for m in self.milestones if m.status not in ("Paid", "Refunded"))

    def to_dict(self) -> dict[str, Any]:
        return {
            "client": self.client,
            "freelancer": self.freelancer,
            "mint": self.mint,
            "agreement_id": self.agreement_id,
            "bump": self.bump,
            "status": self.status,
            "agreement_hash": self.agreement_hash,
            "version": self.version,
            "total_amount": str(self.total_amount),
            "review_window_secs": self.review_window_secs,
            "grace_period_secs": self.grace_period_secs,
            "revision_extension_secs": self.revision_extension_secs,
            "created_at": self.created_at,
            "accepted_at": self.accepted_at,
            "milestones": [
                {
                    "index": i,
                    "amount": str(m.amount),
                    "deadline": m.deadline,
                    "status": m.status,
                    "criteria_count": m.criteria_count,
                    "submitted_at": m.submitted_at,
                    "submission_hash": m.submission_hash,
                    "rejection_count": m.rejection_count,
                    "rejected_criterion": m.rejected_criterion,
                    "rejection_reason_hash": m.rejection_reason_hash,
                }
                for i, m in enumerate(self.milestones)
            ],
        }

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "EscrowState":
        ms = [
            MilestoneState(
                amount=int(m["amount"]),
                deadline=m["deadline"],
                status=m["status"],
                criteria_count=m["criteria_count"],
                submitted_at=m["submitted_at"],
                submission_hash=m["submission_hash"],
                rejection_count=m["rejection_count"],
                rejected_criterion=m["rejected_criterion"],
                rejection_reason_hash=m["rejection_reason_hash"],
            )
            for m in d["milestones"]
        ]
        return cls(
            client=d["client"],
            freelancer=d["freelancer"],
            mint=d["mint"],
            agreement_id=d["agreement_id"],
            bump=d.get("bump", 0),
            status=d["status"],
            agreement_hash=d["agreement_hash"],
            version=d["version"],
            total_amount=int(d["total_amount"]),
            review_window_secs=d["review_window_secs"],
            grace_period_secs=d["grace_period_secs"],
            revision_extension_secs=d["revision_extension_secs"],
            created_at=d["created_at"],
            accepted_at=d["accepted_at"],
            milestones=ms,
        )


def decode_escrow(data: bytes) -> EscrowState:
    if len(data) < ESCROW_ACCOUNT_SIZE or data[:8] != ESCROW_DISCRIMINATOR:
        raise LayoutError("not a BountyMind Escrow account")
    r = _Reader(data, 8)
    head = dict(
        client=r.pubkey(), freelancer=r.pubkey(), mint=r.pubkey(), agreement_id=r.take(16).hex(), bump=r.u8()
    )
    status_idx = r.u8()
    if status_idx >= len(ESCROW_STATUSES):
        raise LayoutError("invalid escrow status")
    rest = dict(
        agreement_hash=r.take(32).hex(),
        version=r.u16(),
        total_amount=r.u64(),
        review_window_secs=r.i64(),
        grace_period_secs=r.i64(),
        revision_extension_secs=r.i64(),
        created_at=r.i64(),
        accepted_at=r.i64(),
    )
    count = r.u8()
    if not 1 <= count <= MAX_MILESTONES:
        raise LayoutError("invalid milestone count")
    milestones = []
    for _ in range(MAX_MILESTONES):
        amount, deadline = r.u64(), r.i64()
        st = r.u8()
        if st >= len(MILESTONE_STATUSES):
            raise LayoutError("invalid milestone status")
        milestones.append(
            MilestoneState(
                amount=amount,
                deadline=deadline,
                status=MILESTONE_STATUSES[st],
                criteria_count=r.u8(),
                submitted_at=r.i64(),
                submission_hash=r.take(32).hex(),
                rejection_count=r.u8(),
                rejected_criterion=r.u8(),
                rejection_reason_hash=r.take(32).hex(),
            )
        )
    return EscrowState(status=ESCROW_STATUSES[status_idx], milestones=milestones[:count], **head, **rest)


def encode_escrow(s: EscrowState) -> bytes:
    """Serialize an EscrowState exactly as the program stores it (fixtures and vectors)."""
    out = bytearray(ESCROW_DISCRIMINATOR)
    out += b58decode32(s.client) + b58decode32(s.freelancer) + b58decode32(s.mint)
    out += bytes.fromhex(s.agreement_id) + bytes([s.bump, ESCROW_STATUSES.index(s.status)])
    out += bytes.fromhex(s.agreement_hash)
    out += struct.pack(
        "<HQqqqqq",
        s.version,
        s.total_amount,
        s.review_window_secs,
        s.grace_period_secs,
        s.revision_extension_secs,
        s.created_at,
        s.accepted_at,
    )
    out += bytes([len(s.milestones)])
    padding = [MilestoneState(amount=0, deadline=0, criteria_count=0)] * (MAX_MILESTONES - len(s.milestones))
    for m in list(s.milestones) + padding:
        out += struct.pack(
            "<QqBBq", m.amount, m.deadline, MILESTONE_STATUSES.index(m.status), m.criteria_count, m.submitted_at
        )
        out += bytes.fromhex(m.submission_hash) + bytes([m.rejection_count, m.rejected_criterion])
        out += bytes.fromhex(m.rejection_reason_hash)
    if len(out) != ESCROW_ACCOUNT_SIZE:
        raise LayoutError(f"encoded escrow has wrong size {len(out)}")
    return bytes(out)
