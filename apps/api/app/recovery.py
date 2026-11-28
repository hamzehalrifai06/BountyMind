"""Restore one Devnet agreement after a database loss, from forensically recovered records.

Used only by scripts/restore_agreement.py, against a NEW database. Nothing here moves funds or
sends transactions; the chain is only read.

Every restored item must prove itself:
- the agreement document must hash to the agreement_hash stored in the on-chain escrow, and its
  parties, mint, version, milestone amounts, deadlines and total must equal the escrow's;
- both approvals must be valid wallet signatures of the exact approval message. They are re-signed
  at recovery time and recorded as such (created_at = now plus a RecoveryRecord), never backdated;
- submissions must hash to their recorded content_hash;
- chain events are recorded only by the normal POST /tx verifier, from real confirmed signatures;
- the escrow is then bound and mirrored by the normal POST /sync logic ("Re-read chain").
Any failure raises RestoreError and the caller discards the new database.
"""

from __future__ import annotations

import hashlib
import json
from typing import Any

from sqlalchemy.orm import Session

from app.auth import SessionInfo, verify_wallet_signature
from app.canonical import hash_document
from app.db import Advisory, Agreement, Approval, RecoveryRecord, Submission
from app.errors import ApiError
from app.routers.agreements import TxRequest, approval_message, submit_tx, sync_escrow
from app.schemas.agreement import AgreementDocument
from app.services import canonical_record, configured_mint, configured_program_id, serialize, store_version
from app.solana.rpc import ChainUnavailable, get_chain_reader
from app.solana.verify import VerificationError, read_escrow_unbound


class RestoreError(Exception):
    pass


def _require(ok: bool, message: str) -> None:
    if not ok:
        raise RestoreError(message)


def restore_agreement(
    db: Session,
    *,
    records: dict[str, Any],
    agreement_id: str,
    client_signature: str,
    freelancer_signature: str,
    tx_signatures: list[str],
    now: int,
    evidence: dict[str, Any] | None = None,
) -> dict[str, Any]:
    rec = (records.get("agreements") or {}).get(agreement_id)
    _require(rec is not None and rec.get("document") is not None, f"no recovered document for {agreement_id}")
    _require(db.get(Agreement, agreement_id) is None, "agreement already exists in the target database")

    # 1. The document: schema-valid, unchanged by validation, hashing to the on-chain hash.
    raw = rec["document"]
    try:
        doc = AgreementDocument.model_validate(raw)
    except Exception as exc:  # pydantic ValidationError
        raise RestoreError(f"recovered document fails the agreement schema: {exc}") from exc
    hashable = doc.to_hashable()
    _require(hashable == raw, "schema validation would change the recovered document")
    _require(doc.agreement_id == agreement_id, "document agreement_id differs")
    canonical, digest = hash_document(hashable)

    program_id, mint = configured_program_id(), configured_mint()
    _require(bool(program_id and mint), "Devnet program id / mint are not configured")
    _require(doc.mint == mint, "document mint is not the configured BountyMind mint")
    try:
        escrow_addr, vault, state = read_escrow_unbound(
            get_chain_reader(), program_id=program_id, client=doc.client_wallet, freelancer=doc.freelancer_wallet,
            mint=doc.mint, agreement_id=agreement_id,
        )
    except (VerificationError, ChainUnavailable) as exc:
        raise RestoreError(f"cannot verify the on-chain escrow: {exc}") from exc
    _require(state.agreement_hash == digest, f"document hash {digest} != on-chain agreement_hash {state.agreement_hash}")
    _require(state.version == doc.version, "document version differs from the escrow's")
    _require(len(state.milestones) == len(doc.milestones), "milestone count differs from the escrow's")
    for m, onchain in zip(doc.milestones, state.milestones):
        _require(int(m.amount) == onchain.amount, f"milestone {m.index} amount differs from the escrow's")
        _require(m.deadline == onchain.deadline, f"milestone {m.index} deadline differs from the escrow's")
    _require(int(doc.total_amount) == state.total_amount, "total differs from the escrow's")

    # 2. Both approvals: valid signatures of the exact message, by the right wallet for each role.
    message = approval_message(agreement_id, doc.version, digest)
    signatures = {"client": (doc.client_wallet, client_signature), "freelancer": (doc.freelancer_wallet, freelancer_signature)}
    for role, (wallet, sig) in signatures.items():
        _require(verify_wallet_signature(wallet, message, sig), f"{role} signature is not valid for {wallet}")

    # 3. The version row's provenance comes from the recovered fragment, never invented.
    vf = rec.get("version_fragment") or {}
    _require(vf.get("created_by") == doc.client_wallet, "recovered version creator is not the client")
    _require(isinstance(vf.get("created_at"), int) and vf["created_at"] > 0, "recovered version timestamp missing")

    agreement = Agreement(
        id=agreement_id, execution_mode="devnet", status="ready_to_fund", client_wallet=doc.client_wallet,
        freelancer_wallet=doc.freelancer_wallet, current_version=doc.version,
        # The agreement row itself was not recovered; it is created in the same request as version 1,
        # so the recovered version timestamp is its creation time (recorded in the audit trail).
        created_at=vf["created_at"],
    )
    db.add(agreement)
    row = store_version(db, agreement, hashable, vf["created_by"])
    _require(row.hash == digest and row.canonical == canonical.decode("utf-8"), "stored version hash differs")
    row.created_at = vf["created_at"]

    for role, (wallet, sig) in signatures.items():
        db.add(Approval(agreement_id=agreement_id, version=doc.version, hash=digest, role=role, wallet=wallet,
                        signature=sig, created_at=now))

    # 4. Submissions must reproduce their content hash from their own fields.
    restored_subs = []
    for s in records.get("submissions", []):
        if s["agreement_id"] != agreement_id:
            continue
        links = json.loads(s["links"]) if isinstance(s["links"], str) else s["links"]
        canon, h = canonical_record({"agreement_id": agreement_id, "milestone_index": s["milestone_index"],
                                     "submission_id": s["id"], "links": links, "notes": s["notes"]})
        _require(h == s["content_hash"], f"submission {s['id']} does not reproduce its content hash")
        _require(0 <= s["milestone_index"] < len(doc.milestones), f"submission {s['id']} has an invalid milestone")
        db.add(Submission(id=s["id"], agreement_id=agreement_id, milestone_index=s["milestone_index"], links=links,
                          notes=s["notes"], canonical=canon, content_hash=h, onchain=False, created_at=s["created_at"]))
        restored_subs.append(s["id"])

    # 5. AI advisory reports (no on-chain anchor): only for restored submissions, as recovered.
    restored_advs = 0
    for a in records.get("advisories", []):
        if a["agreement_id"] != agreement_id:
            continue
        _require(a.get("report_valid_json") and isinstance(a.get("report"), dict), "malformed advisory report")
        _require(a["submission_id"] in restored_subs, "advisory refers to a submission that was not restored")
        _require(a["report"].get("submission_id") == a["submission_id"], "advisory report names another submission")
        db.add(Advisory(submission_id=a["submission_id"], agreement_id=agreement_id, report=a["report"],
                        created_at=a["created_at"]))
        restored_advs += 1

    # 6. Audit trail: what was restored, from what, and what was re-signed at recovery time.
    def record(kind: str, detail: dict[str, Any]) -> None:
        db.add(RecoveryRecord(agreement_id=agreement_id, kind=kind, detail=detail, created_at=now))

    record("agreement_restored", {
        "note": "Restored after a local database loss from forensically recovered records. The document "
                "hash was verified against the on-chain escrow before restoring.",
        "agreement_hash": digest, "escrow": escrow_addr, "vault": vault,
        "agreement_created_at_source": "recovered agreement_versions row (same request as agreement creation)",
        "submissions_restored": restored_subs, "advisories_restored": restored_advs,
        "evidence": evidence or {},
    })
    for role, (wallet, sig) in signatures.items():
        record("approval_reconfirmation", {
            "role": role, "wallet": wallet, "version": doc.version, "hash": digest,
            "message_sha256": hashlib.sha256(message.encode("utf-8")).hexdigest(),
            "note": "Approval re-signed by this wallet during recovery; the original approval record was lost. "
                    "Not a historical record.",
        })
    db.commit()

    # 7. Chain events: only through the normal /tx verifier, in chronological order.
    session = SessionInfo(wallet=doc.client_wallet, demo=False)
    for sig in tx_signatures:
        try:
            submit_tx(agreement_id, TxRequest(signature=sig), session, db, now)
        except ApiError as exc:
            raise RestoreError(f"transaction {sig} failed verification: {exc.detail}") from exc
    # 8. Bind and mirror the escrow exactly like "Re-read chain".
    try:
        result = sync_escrow(agreement_id, session, db, now)
    except ApiError as exc:
        raise RestoreError(f"re-read chain failed: {exc.detail}") from exc
    _require(result["funded_version"] == doc.version, "escrow did not bind to the restored version")
    return serialize(db, db.get(Agreement, agreement_id))
