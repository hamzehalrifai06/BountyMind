"""Generate packages/shared/program-vectors.json.

Cross-language checks of the hand-written program layout:
- PDA / ATA derivation (Python pure implementation vs @solana/web3.js)
- instruction encoding (Python vs apps/web/src/lib/program.ts)
- Escrow account decoding

Run from the repository root:
    apps/api/.venv/Scripts/python packages/shared/generate_program_vectors.py
"""

import hashlib
import json
import sys
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "apps" / "api"))

from app.solana.layout import (  # noqa: E402
    DISCRIMINATORS,
    ESCROW_DISCRIMINATOR,
    EscrowState,
    MilestoneState,
    decode_escrow,
    encode_escrow,
    encode_instruction,
)
from app.solana.pda import associated_token_address, b58encode, escrow_pda  # noqa: E402


def key(label: str) -> str:
    return b58encode(hashlib.sha256(label.encode()).digest())


PROGRAM_ID = key("bountymind-test-program")
CLIENT = key("bountymind-test-client")
FREELANCER = key("bountymind-test-freelancer")
MINT = key("bountymind-test-mint")
AGREEMENT_ID = "0f8b6f0e-5a7c-4c1e-9d0b-2b6a1f3e4c5d"
HASH = hashlib.sha256(b"agreement").hexdigest()
SUB_HASH = hashlib.sha256(b"submission").hexdigest()
REASON_HASH = hashlib.sha256(b"reason").hexdigest()


def main() -> None:
    agreement_bytes = uuid.UUID(AGREEMENT_ID).bytes
    escrow, bump = escrow_pda(PROGRAM_ID, CLIENT, agreement_bytes)
    vault = associated_token_address(escrow, MINT)

    create_args = {
        "agreement_id": agreement_bytes.hex(),
        "agreement_hash": HASH,
        "version": 3,
        "freelancer": FREELANCER,
        "total_amount": 18446744073709551615,
        "review_window_secs": 345600,
        "grace_period_secs": 259200,
        "revision_extension_secs": 120,
        "milestones": [
            {"amount": 18446744073709551614, "deadline": 1765000000, "criteria_count": 2},
            {"amount": 1, "deadline": 1765600000, "criteria_count": 10},
        ],
    }
    instructions = [
        ("create_and_fund", create_args),
        ("accept_agreement", {"expected_hash": HASH, "expected_version": 65535}),
        ("cancel_before_accept", {}),
        ("submit_milestone", {"index": 4, "submission_hash": SUB_HASH}),
        ("approve_milestone", {"index": 1}),
        ("reject_milestone", {"index": 2, "criterion_index": 9, "reason_hash": REASON_HASH}),
        ("claim_after_timeout", {"index": 3}),
        ("reclaim_expired", {"index": 0}),
    ]

    state = EscrowState(
        client=CLIENT,
        freelancer=FREELANCER,
        mint=MINT,
        agreement_id=agreement_bytes.hex(),
        bump=bump,
        status="Active",
        agreement_hash=HASH,
        version=2,
        total_amount=3_000_000,
        review_window_secs=120,
        grace_period_secs=120,
        revision_extension_secs=120,
        created_at=1764000000,
        accepted_at=1764000100,
        milestones=[
            MilestoneState(amount=1_000_000, deadline=1765000000, status="Paid", criteria_count=2,
                           submitted_at=1764000200, submission_hash=SUB_HASH),
            MilestoneState(amount=2_000_000, deadline=-5, status="Disputed", criteria_count=3,
                           submitted_at=1764000300, submission_hash=SUB_HASH, rejection_count=2,
                           rejected_criterion=1, rejection_reason_hash=REASON_HASH),
        ],
    )
    account = encode_escrow(state)
    assert decode_escrow(account) == state

    out = {
        "discriminators": {k: list(v) for k, v in DISCRIMINATORS.items()},
        "escrow_account_discriminator": list(ESCROW_DISCRIMINATOR),
        "pda": {
            "program_id": PROGRAM_ID,
            "client": CLIENT,
            "agreement_id": AGREEMENT_ID,
            "mint": MINT,
            "escrow": escrow,
            "bump": bump,
            "vault": vault,
        },
        "instructions": [
            {
                "name": name,
                "args": json.loads(json.dumps(args, default=str), parse_int=str) if name == "create_and_fund" else args,
                "data_hex": encode_instruction(name, args).hex(),
            }
            for name, args in instructions
        ],
        "escrow_account": {"data_hex": account.hex(), "decoded": state.to_dict()},
    }
    path = Path(__file__).with_name("program-vectors.json")
    path.write_text(json.dumps(out, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {path}")


if __name__ == "__main__":
    main()
