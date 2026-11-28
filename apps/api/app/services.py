"""Shared agreement helpers: access control, serialization, verifier context."""

from __future__ import annotations

import json
import uuid
from typing import Any

from sqlalchemy.orm import Session

from app.canonical import hash_document
from app.config import SIMULATED_MINT, is_usable_pubkey, settings
from app.db import Advisory, Agreement, AgreementVersion, Approval, ChainEvent, RecoveryRecord, Rejection, Submission
from app.errors import not_found
from app.solana.verify import AgreementContext, expected_addresses

# SIMULATED_MINT is imported above and re-exported from here; it lives in app.config so the
# configuration checks can recognise it without an import cycle.


def configured_mint() -> str | None:
    """The real Devnet test mint, or None if unset, malformed, a placeholder, or the simulated mint.

    SIMULATED_MINT is never a real Devnet mint, even if it is configured as one.
    """
    value = settings.token_mint
    return value if is_usable_pubkey(value) and value != SIMULATED_MINT else None


def configured_program_id() -> str | None:
    """The deployed BountyMind program id, or None if unset, malformed or a placeholder."""
    return settings.program_id if is_usable_pubkey(settings.program_id) else None


def devnet_ready() -> bool:
    return configured_mint() is not None and configured_program_id() is not None


def document_mint(execution_mode: str) -> str | None:
    """The mint an agreement document must name.

    devnet: only a valid configured mint (None otherwise; never the simulated mint).
    simulated: the configured mint if valid, else the clearly-labelled SIMULATED_MINT.
    """
    real = configured_mint()
    if execution_mode == "devnet":
        return real
    return real or SIMULATED_MINT


def drafting_mint() -> str:
    """Mint written into an AI draft. Always a valid key, so drafting never depends on Devnet
    configuration. A draft holding SIMULATED_MINT can only become a simulated agreement:
    creating a devnet agreement requires the real configured mint."""
    return document_mint("simulated") or SIMULATED_MINT


def role_of(agreement: Agreement, wallet: str) -> str | None:
    if wallet == agreement.client_wallet:
        return "client"
    if wallet == agreement.freelancer_wallet:
        return "freelancer"
    return None


def get_for_party(db: Session, agreement_id: str, wallet: str) -> tuple[Agreement, str]:
    try:
        uuid.UUID(agreement_id)
    except ValueError:
        raise not_found("agreement not found")
    agreement = db.get(Agreement, agreement_id)
    role = role_of(agreement, wallet) if agreement else None
    if agreement is None or role is None:
        # Same response for "missing" and "not yours" so ids cannot be probed (no IDOR oracle).
        raise not_found("agreement not found")
    return agreement, role


def version_row(db: Session, agreement: Agreement, version: int) -> AgreementVersion:
    row = (
        db.query(AgreementVersion)
        .filter(AgreementVersion.agreement_id == agreement.id, AgreementVersion.version == version)
        .one_or_none()
    )
    if row is None:
        raise not_found("version not found")
    return row


def store_version(db: Session, agreement: Agreement, document: dict[str, Any], created_by: str) -> AgreementVersion:
    canonical, digest = hash_document(document)
    row = AgreementVersion(
        agreement_id=agreement.id,
        version=document["version"],
        document=document,
        canonical=canonical.decode("utf-8"),
        hash=digest,
        created_by=created_by,
    )
    db.add(row)
    return row


def canonical_record(payload: dict[str, Any]) -> tuple[str, str]:
    canonical, digest = hash_document(payload)
    return canonical.decode("utf-8"), digest


def verifier_context(db: Session, agreement: Agreement, version: int) -> AgreementContext:
    v = version_row(db, agreement, version)
    subs: dict[int, set[str]] = {}
    for s in db.query(Submission).filter(Submission.agreement_id == agreement.id):
        subs.setdefault(s.milestone_index, set()).add(s.content_hash)
    rejs: dict[int, dict[str, int]] = {}
    for r in db.query(Rejection).filter(Rejection.agreement_id == agreement.id):
        rejs.setdefault(r.milestone_index, {})[r.reason_hash] = r.criterion_index
    return AgreementContext(
        agreement_id=agreement.id,
        client=agreement.client_wallet,
        freelancer=agreement.freelancer_wallet,
        program_id=configured_program_id() or "",
        mint=v.document["mint"],
        document=v.document,
        document_hash=v.hash,
        known_submission_hashes=subs,
        known_rejections=rejs,
    )


def serialize(db: Session, a: Agreement) -> dict[str, Any]:
    versions = db.query(AgreementVersion).filter(AgreementVersion.agreement_id == a.id).order_by(AgreementVersion.version)
    approvals = db.query(Approval).filter(Approval.agreement_id == a.id).all()
    approved = {(ap.version, ap.role) for ap in approvals}
    events = db.query(ChainEvent).filter(ChainEvent.agreement_id == a.id).order_by(ChainEvent.id)
    subs = db.query(Submission).filter(Submission.agreement_id == a.id).order_by(Submission.created_at)
    rejs = db.query(Rejection).filter(Rejection.agreement_id == a.id).order_by(Rejection.created_at)
    advs = db.query(Advisory).filter(Advisory.agreement_id == a.id).order_by(Advisory.id)

    chain = {"program_id": configured_program_id(), "mint": None, "escrow_pda": None, "vault": None}
    latest = None
    for v in versions:
        latest = v
    if latest is not None:
        chain["mint"] = latest.document["mint"]
    if a.execution_mode == "devnet" and configured_program_id() and latest is not None:
        ctx = verifier_context(db, a, a.funded_version or a.current_version)
        chain["escrow_pda"], chain["vault"] = expected_addresses(ctx)

    escrow = None
    if a.escrow_state is not None:
        escrow = {
            "source": "simulated" if a.execution_mode == "simulated" else "devnet",
            "synced_at": a.escrow_synced_at,
            "vault_balance": a.vault_balance,
            **{k: v for k, v in a.escrow_state.items() if k not in ("client", "freelancer", "mint", "agreement_id", "bump")},
        }

    return {
        "id": a.id,
        "execution_mode": a.execution_mode,
        "status": a.status,
        "client_wallet": a.client_wallet,
        "freelancer_wallet": a.freelancer_wallet,
        "current_version": a.current_version,
        "funded_version": a.funded_version,
        "versions": [
            {
                "version": v.version,
                "hash": v.hash,
                "canonical": v.canonical,
                "document": v.document,
                "created_by": v.created_by,
                "created_at": v.created_at,
                "approvals": {
                    "client": (v.version, "client") in approved,
                    "freelancer": (v.version, "freelancer") in approved,
                },
            }
            for v in db.query(AgreementVersion)
            .filter(AgreementVersion.agreement_id == a.id)
            .order_by(AgreementVersion.version)
        ],
        "escrow": escrow,
        "transactions": [
            {
                "signature": e.signature,
                "instruction": e.instruction,
                "simulated": e.simulated,
                "milestone_index": e.milestone_index,
                "actor": e.actor,
                "at": e.at,
                "explorer_url": f"https://explorer.solana.com/tx/{e.signature}?cluster=devnet" if e.signature else None,
            }
            for e in events
        ],
        "submissions": [
            {
                "id": s.id,
                "milestone_index": s.milestone_index,
                "links": s.links,
                "notes": s.notes,
                "content_hash": s.content_hash,
                "created_at": s.created_at,
                "onchain": s.onchain,
            }
            for s in subs
        ],
        "rejections": [
            {
                "id": r.id,
                "milestone_index": r.milestone_index,
                "criterion_id": r.criterion_id,
                "criterion_index": r.criterion_index,
                "explanation": r.explanation,
                "reason_hash": r.reason_hash,
                "created_at": r.created_at,
                "onchain": r.onchain,
            }
            for r in rejs
        ],
        "advisories": [{"submission_id": ad.submission_id, "report": ad.report} for ad in advs],
        "chain": chain,
        # Data restored after a database loss is labelled as such (empty for normal agreements).
        "recovery": [
            {"kind": r.kind, "detail": r.detail, "created_at": r.created_at}
            for r in db.query(RecoveryRecord).filter(RecoveryRecord.agreement_id == a.id).order_by(RecoveryRecord.id)
        ],
    }


def json_size_ok(value: Any, limit: int = 200_000) -> bool:
    return len(json.dumps(value, ensure_ascii=False)) <= limit
