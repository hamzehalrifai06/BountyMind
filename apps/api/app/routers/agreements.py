"""Agreement lifecycle: versions, approvals, chain verification, simulation, submissions."""

from __future__ import annotations

import uuid
from typing import Literal

import base58
from fastapi import APIRouter, Depends
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app import escrow_rules
from app.canonical import hash_document
from app.ai.advisory import DISCLAIMER, build_advisory
from app.ai.agreements import AIOutputInvalid
from app.ai.http import ai_error
from app.ai.provider import AIProviderError, get_provider
from app.auth import SessionInfo, current_session, current_wallet, is_demo_identity, verify_wallet_signature
from app.clock import get_now
from app.config import settings
from app.db import Advisory, Agreement, AgreementVersion, Approval, ChainEvent, Rejection, Submission, get_db
from app.errors import ApiError, bad_request, conflict, forbidden, not_configured, not_found, upstream
from app.evidence.collect import collect_evidence
from app.evidence.fetch import EvidenceError, validate_url
from app.schemas.agreement import AgreementDocument, check_ready_to_fund
from app.services import (
    SIMULATED_MINT,
    canonical_record,
    configured_mint,
    configured_program_id,
    devnet_ready,
    document_mint,
    get_for_party,
    serialize,
    store_version,
    verifier_context,
    version_row,
)
from app.solana.layout import ZERO_HASH, EscrowState
from app.solana.pda import escrow_pda
from app.solana.rpc import ChainUnavailable, get_chain_reader
from app.solana.verify import (
    VerificationError,
    escrow_account_exists,
    read_escrow,
    read_escrow_unbound,
    verify_transaction,
)

router = APIRouter()


def approval_message(agreement_id: str, version: int, digest: str) -> str:
    return (
        "BountyMind agreement approval\n"
        f"Agreement: {agreement_id}\n"
        f"Version: {version}\n"
        f"Hash: {digest}\n"
        "Network: devnet"
    )


def _parse_document(raw: dict) -> AgreementDocument:
    try:
        return AgreementDocument.model_validate(raw)
    except ValidationError as exc:
        err = exc.errors()[0]
        loc = ".".join(str(p) for p in err.get("loc", ()))
        raise bad_request("invalid_document", f"{loc}: {err['msg']}" if loc else err["msg"])


def _require_devnet_config() -> None:
    """Real on-chain actions need a valid program id AND a valid real mint (never placeholders)."""
    if not devnet_ready():
        raise not_configured("Devnet is not configured: " + "; ".join(settings.devnet_problems()))


def _check_mint(doc: AgreementDocument, mode: str) -> None:
    if mode == "devnet":
        _require_devnet_config()
        if doc.mint == SIMULATED_MINT:
            raise bad_request("simulated_mint", "the simulated mint can never be used for a Devnet agreement")
        if doc.mint != configured_mint():
            raise bad_request("invalid_mint", "document mint is not the configured BountyMind Devnet test mint")
    elif doc.mint != document_mint("simulated"):
        raise bad_request("invalid_mint", "document mint is not the configured mint for simulated agreements")


# ---- Funding integrity (R1) ------------------------------------------------------------------
# The client can fund the escrow on-chain before the backend records it (or the /tx call can be
# lost). The escrow PDA depends only on (client, agreement id) and the escrow stores the agreement
# hash and version, so a fresh account read identifies exactly which stored version was funded.


def _escrow_exists_onchain(agreement: Agreement) -> bool:
    """Fail closed: if the chain cannot be read, the caller must refuse the change."""
    try:
        return escrow_account_exists(
            get_chain_reader(), program_id=configured_program_id() or "", client=agreement.client_wallet,
            agreement_id=agreement.id,
        )
    except ChainUnavailable as exc:
        raise ApiError(
            503, "chain_unavailable", f"cannot confirm on-chain that this agreement has no escrow yet ({exc}); try again"
        ) from exc


def _doubly_approved(db: Session, agreement: Agreement, row: AgreementVersion) -> bool:
    """Both parties approved exactly this version and hash with a valid wallet signature.

    Signatures are re-verified here (not just looked up), so an approval row inserted or altered
    directly in the database cannot make an unapproved version bindable.
    """
    expected = {"client": agreement.client_wallet, "freelancer": agreement.freelancer_wallet}
    message = approval_message(agreement.id, row.version, row.hash)
    ok: set[str] = set()
    for ap in db.query(Approval).filter(Approval.agreement_id == agreement.id, Approval.version == row.version):
        if ap.hash == row.hash and expected.get(ap.role) == ap.wallet and verify_wallet_signature(
            ap.wallet, message, ap.signature
        ):
            ok.add(ap.role)
    return ok == {"client", "freelancer"}


def _has_doubly_approved_version(db: Session, agreement: Agreement) -> bool:
    rows = db.query(AgreementVersion).filter(AgreementVersion.agreement_id == agreement.id)
    return any(_doubly_approved(db, agreement, row) for row in rows)


_MISMATCH_CODES = {"agreement_hash_mismatch", "agreement_version_mismatch"}


def _verification_error(exc: VerificationError) -> ApiError:
    """Structured mapping: integrity mismatches are 409 conflicts; other verification failures 400."""
    if exc.code in _MISMATCH_CODES or exc.code == "tx_not_confirmed":
        return ApiError(409, exc.code, exc.message)
    return ApiError(400, exc.code, exc.message)


def _check_stored_integrity(row: AgreementVersion) -> None:
    """The stored document must still hash to its recorded hash (detects a rewritten database row)."""
    if hash_document(row.document)[1] != row.hash:
        raise conflict(
            "agreement_hash_mismatch",
            f"the stored agreement version {row.version} no longer matches its recorded hash",
        )


def _funded_context(db: Session, agreement: Agreement):
    row = version_row(db, agreement, agreement.funded_version)
    _check_stored_integrity(row)
    return verifier_context(db, agreement, row.version)


def _bind_funded_version(db: Session, agreement: Agreement, state: EscrowState) -> AgreementVersion:
    """The stored version an on-chain escrow commits to, or an error. Never guesses.

    Required: same version number AND same hash; the stored document still hashes to that hash
    (detects a rewritten database row); same mint; both parties signed approvals of it.
    """
    row = (
        db.query(AgreementVersion)
        .filter(AgreementVersion.agreement_id == agreement.id, AgreementVersion.version == state.version)
        .one_or_none()
    )
    if row is None:
        raise conflict(
            "agreement_version_mismatch",
            f"the on-chain escrow commits to agreement version {state.version}, which is not on record",
        )
    if row.hash != state.agreement_hash:
        raise conflict(
            "agreement_hash_mismatch",
            f"the on-chain escrow's agreement hash differs from the stored hash of version {row.version}",
        )
    _check_stored_integrity(row)
    if row.document.get("mint") != state.mint:
        raise conflict("escrow_mismatch", "on-chain mint differs from the agreement version")
    if not _doubly_approved(db, agreement, row):
        raise conflict(
            "funded_version_unapproved",
            f"the on-chain escrow funds version {row.version}, which both parties have not approved; "
            "it cannot be recorded (the freelancer cannot accept it either)",
        )
    return row


def _read_and_bind(
    db: Session, agreement: Agreement, *, missing: tuple[str, str] = ("not_funded", "no escrow exists on-chain for this agreement yet")
) -> tuple[AgreementVersion, EscrowState, int | None]:
    """Read the escrow without assuming a version, then bind it to the version it commits to."""
    try:
        reader = get_chain_reader()
        _, vault, state = read_escrow_unbound(
            reader, program_id=configured_program_id() or "", client=agreement.client_wallet,
            freelancer=agreement.freelancer_wallet, mint=configured_mint() or "", agreement_id=agreement.id,
        )
        balance = reader.get_token_balance(vault)
    except VerificationError as exc:
        if exc.code == "escrow_not_found":
            raise conflict(*missing)
        raise _verification_error(exc)
    except ChainUnavailable as exc:
        raise upstream("chain_unavailable", str(exc))
    return _bind_funded_version(db, agreement, state), state, balance


# ---- Create / read ----------------------------------------------------------------------


class CreateAgreement(BaseModel):
    model_config = ConfigDict(extra="forbid")
    document: dict
    execution_mode: Literal["devnet", "simulated"]


@router.post("/agreements")
def create_agreement(
    body: CreateAgreement,
    session: SessionInfo = Depends(current_session),
    db: Session = Depends(get_db),
    now: int = Depends(get_now),
):
    wallet = session.wallet
    doc = _parse_document(body.document)
    if doc.client_wallet != wallet:
        raise forbidden("only the client can create the agreement")
    demo_parties = is_demo_identity(doc.client_wallet) or is_demo_identity(doc.freelancer_wallet)
    if session.demo or demo_parties:
        # Local demo identities exist only for simulated agreements between the two of them.
        if body.execution_mode != "simulated":
            raise forbidden("local demo sessions can only create simulated agreements")
        if not (is_demo_identity(doc.client_wallet) and is_demo_identity(doc.freelancer_wallet)):
            raise forbidden("local demo agreements must be between the two demo identities")
    if doc.version != 1:
        raise bad_request("invalid_version", "a new agreement starts at version 1")
    _check_mint(doc, body.execution_mode)
    problems = check_ready_to_fund(doc, now)
    if problems:
        raise bad_request("invalid_deadline", "; ".join(problems))
    if db.get(Agreement, doc.agreement_id) is not None:
        raise conflict("duplicate_agreement", "agreement id already exists")
    agreement = Agreement(
        id=doc.agreement_id,
        execution_mode=body.execution_mode,
        status="draft",
        client_wallet=doc.client_wallet,
        freelancer_wallet=doc.freelancer_wallet,
        current_version=1,
    )
    db.add(agreement)
    store_version(db, agreement, doc.to_hashable(), wallet)
    db.commit()
    return serialize(db, agreement)


@router.get("/agreements")
def list_agreements(wallet: str = Depends(current_wallet), db: Session = Depends(get_db)):
    rows = (
        db.query(Agreement)
        .filter((Agreement.client_wallet == wallet) | (Agreement.freelancer_wallet == wallet))
        .order_by(Agreement.created_at.desc())
        .all()
    )
    return [serialize(db, a) for a in rows]


@router.get("/agreements/{agreement_id}")
def get_agreement(agreement_id: str, wallet: str = Depends(current_wallet), db: Session = Depends(get_db)):
    agreement, _ = get_for_party(db, agreement_id, wallet)
    return serialize(db, agreement)


# ---- Versions & approvals -----------------------------------------------------------------


class NewVersion(BaseModel):
    model_config = ConfigDict(extra="forbid")
    document: dict


@router.post("/agreements/{agreement_id}/versions")
def new_version(
    agreement_id: str,
    body: NewVersion,
    wallet: str = Depends(current_wallet),
    db: Session = Depends(get_db),
    now: int = Depends(get_now),
):
    agreement, _ = get_for_party(db, agreement_id, wallet)
    if agreement.status == "funded" or agreement.escrow_state is not None:
        raise conflict("already_funded", "amendments after funding are not supported in this MVP")
    doc = _parse_document(body.document)
    if doc.agreement_id != agreement.id:
        raise bad_request("invalid_document", "agreement_id cannot change")
    if (doc.client_wallet, doc.freelancer_wallet) != (agreement.client_wallet, agreement.freelancer_wallet):
        raise bad_request("invalid_document", "parties cannot change")
    if doc.version != agreement.current_version + 1:
        raise bad_request("invalid_version", f"version must be {agreement.current_version + 1}")
    _check_mint(doc, agreement.execution_mode)
    problems = check_ready_to_fund(doc, now)
    if problems:
        raise bad_request("invalid_deadline", "; ".join(problems))
    # The database may not know yet that the escrow was funded (pending or lost /tx): ask the chain.
    if agreement.execution_mode == "devnet" and _escrow_exists_onchain(agreement):
        raise conflict(
            "escrow_exists",
            "an escrow already exists on-chain for this agreement, so it can no longer be amended; "
            "record the funding first (sync)",
        )
    store_version(db, agreement, doc.to_hashable(), wallet)
    agreement.current_version = doc.version
    agreement.status = "draft"  # approvals of older versions no longer count
    db.commit()
    return serialize(db, agreement)


class ApproveRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version: int
    hash: str = Field(pattern=r"^[0-9a-f]{64}$")
    signature: str = Field(max_length=128)


@router.post("/agreements/{agreement_id}/approve")
def approve_version(
    agreement_id: str,
    body: ApproveRequest,
    session: SessionInfo = Depends(current_session),
    db: Session = Depends(get_db),
):
    wallet = session.wallet
    agreement, role = get_for_party(db, agreement_id, wallet)
    if agreement.status == "funded":
        raise conflict("already_funded", "agreement is already funded")
    if body.version != agreement.current_version:
        raise conflict("stale_version", "only the current version can be approved")
    v = version_row(db, agreement, body.version)
    if body.hash != v.hash:
        raise conflict("hash_mismatch", "hash does not match this version")
    if session.demo:
        # Local demo identities have no keys: the approval is recorded as explicitly unsigned.
        if agreement.execution_mode != "simulated":
            raise forbidden("local demo sessions can only approve simulated agreements")
        signature = "LOCAL-DEMO-UNSIGNED"
    else:
        if not verify_wallet_signature(wallet, approval_message(agreement.id, v.version, v.hash), body.signature):
            raise bad_request("invalid_signature", "approval signature is not valid for this wallet")
        signature = body.signature
    # Once an escrow exists on-chain, the agreement is frozen: no new approvals either.
    if agreement.execution_mode == "devnet" and _escrow_exists_onchain(agreement):
        raise conflict(
            "escrow_exists",
            "an escrow already exists on-chain for this agreement, so versions can no longer be approved; "
            "record the funding first (sync)",
        )
    db.add(Approval(agreement_id=agreement.id, version=v.version, hash=v.hash, role=role, wallet=wallet,
                    signature=signature))
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        raise conflict("already_approved", "you already approved this version")
    roles = {a.role for a in db.query(Approval).filter(Approval.agreement_id == agreement.id,
                                                        Approval.version == v.version)}
    if roles == {"client", "freelancer"}:
        agreement.status = "ready_to_fund"
    db.commit()
    return serialize(db, agreement)


# ---- Devnet: verified transactions ----------------------------------------------------------


class TxRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    signature: str = Field(min_length=32, max_length=128)


def _mirror(agreement: Agreement, state: EscrowState, balance: int | None, now: int) -> None:
    agreement.escrow_state = state.to_dict()
    agreement.escrow_synced_at = now
    agreement.vault_balance = None if balance is None else str(balance)


def _mark_onchain_from_state(db: Session, agreement: Agreement, state: EscrowState) -> None:
    """Flag stored submissions/rejections whose exact hash the escrow itself records on-chain.

    Recovers the flag /tx would have set when a confirmed transaction was never recorded (e.g. the
    backend was unavailable). Only the chain's own hashes are trusted; nothing is ever un-flagged.
    """
    for index, m in enumerate(state.milestones):
        if m.submission_hash != ZERO_HASH:
            for s in db.query(Submission).filter(Submission.agreement_id == agreement.id,
                                                 Submission.milestone_index == index,
                                                 Submission.content_hash == m.submission_hash):
                s.onchain = True
        if m.rejection_reason_hash != ZERO_HASH:
            for r in db.query(Rejection).filter(Rejection.agreement_id == agreement.id,
                                                Rejection.milestone_index == index,
                                                Rejection.reason_hash == m.rejection_reason_hash):
                r.onchain = True


@router.post("/agreements/{agreement_id}/tx")
def submit_tx(
    agreement_id: str,
    body: TxRequest,
    session: SessionInfo = Depends(current_session),
    db: Session = Depends(get_db),
    now: int = Depends(get_now),
):
    if session.demo:
        raise forbidden("local demo sessions cannot use Solana transactions")
    agreement, _ = get_for_party(db, agreement_id, session.wallet)
    if agreement.execution_mode != "devnet":
        raise conflict("simulated_agreement", "simulated agreements have no real transactions")
    _require_devnet_config()
    if db.query(ChainEvent).filter(ChainEvent.signature == body.signature).first():
        raise conflict("duplicate_transaction", "this transaction was already processed")
    try:  # cheap format check before any chain read (verify_transaction repeats it)
        if len(base58.b58decode(body.signature)) != 64:
            raise ValueError
    except ValueError:
        raise bad_request("invalid_signature", "not a valid transaction signature")
    if agreement.funded_version is None:
        if not _has_doubly_approved_version(db, agreement):
            raise conflict("not_ready", "both parties must approve the current version before funding")
        # Bind by the hash the on-chain escrow commits to, never by current_version: a version
        # proposed while funding was in flight (race) must not be mistaken for the funded one.
        bound, _, _ = _read_and_bind(
            db, agreement, missing=("tx_not_confirmed", "the escrow is not visible on-chain yet; retry shortly")
        )
        ctx = verifier_context(db, agreement, bound.version)
    else:
        ctx = _funded_context(db, agreement)
    try:
        vt = verify_transaction(get_chain_reader(), body.signature, ctx)
    except VerificationError as exc:
        raise _verification_error(exc)
    except ChainUnavailable as exc:
        raise upstream("chain_unavailable", str(exc))

    if vt.instruction == "create_and_fund":
        agreement.funded_version = ctx.document["version"]
        agreement.status = "funded"
        agreement.escrow_pda = vt.escrow_pda
    elif agreement.funded_version is None:
        raise conflict("not_funded", "the escrow has not been funded through a verified transaction")
    if vt.instruction == "submit_milestone":
        for s in db.query(Submission).filter(Submission.agreement_id == agreement.id,
                                             Submission.content_hash == vt.args["submission_hash"]):
            s.onchain = True
    if vt.instruction == "reject_milestone":
        for r in db.query(Rejection).filter(Rejection.agreement_id == agreement.id,
                                            Rejection.reason_hash == vt.args["reason_hash"]):
            r.onchain = True
    _mirror(agreement, vt.escrow, vt.vault_balance, now)
    db.add(ChainEvent(agreement_id=agreement.id, signature=vt.signature, instruction=vt.instruction,
                      milestone_index=vt.args.get("index"), simulated=False, actor=vt.signer,
                      at=vt.block_time or now))
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise conflict("duplicate_transaction", "this transaction was already processed")
    return serialize(db, agreement)


@router.post("/agreements/{agreement_id}/sync")
def sync_escrow(
    agreement_id: str,
    session: SessionInfo = Depends(current_session),
    db: Session = Depends(get_db),
    now: int = Depends(get_now),
):
    if session.demo:
        raise forbidden("local demo sessions cannot read Solana escrows")
    agreement, _ = get_for_party(db, agreement_id, session.wallet)
    if agreement.execution_mode != "devnet":
        raise conflict("simulated_agreement", "simulated agreements are not on-chain")
    _require_devnet_config()
    if agreement.funded_version is None:
        # Recovery: the escrow may be funded on-chain while /tx was never recorded. Read it, bind it
        # to the exact version it commits to (hash + version + both signed approvals), record it.
        bound, state, balance = _read_and_bind(db, agreement)
        agreement.funded_version = bound.version
        agreement.status = "funded"
        agreement.escrow_pda, _ = escrow_pda(
            configured_program_id() or "", agreement.client_wallet, uuid.UUID(agreement.id).bytes
        )
        _mirror(agreement, state, balance, now)
        _mark_onchain_from_state(db, agreement, state)
        db.add(ChainEvent(agreement_id=agreement.id, signature=None, instruction="recovered_funding",
                          milestone_index=None, simulated=False, actor=state.client, at=now))
        db.commit()
        return serialize(db, agreement)
    ctx = _funded_context(db, agreement)
    try:
        _, _, state, balance = read_escrow(get_chain_reader(), ctx)
    except VerificationError as exc:
        raise _verification_error(exc)
    except ChainUnavailable as exc:
        raise upstream("chain_unavailable", str(exc))
    _mirror(agreement, state, balance, now)
    _mark_onchain_from_state(db, agreement, state)
    db.commit()
    return serialize(db, agreement)


# ---- Simulated mode -----------------------------------------------------------------------


class SimulateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal[
        "create_and_fund", "accept_agreement", "cancel_before_accept", "submit_milestone",
        "approve_milestone", "reject_milestone", "claim_after_timeout", "reclaim_expired",
    ]
    milestone_index: int | None = Field(default=None, ge=0, le=4)
    submission_id: str | None = None
    rejection_id: str | None = None
    expected_hash: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    expected_version: int | None = None


@router.post("/agreements/{agreement_id}/simulate")
def simulate(
    agreement_id: str,
    body: SimulateRequest,
    wallet: str = Depends(current_wallet),
    db: Session = Depends(get_db),
    now: int = Depends(get_now),
):
    agreement, _ = get_for_party(db, agreement_id, wallet)
    if agreement.execution_mode != "simulated":
        raise conflict("devnet_agreement", "devnet agreements can only change through verified transactions")

    def rule_error(exc: escrow_rules.RuleError) -> ApiError:
        return conflict(exc.code, f"rejected by escrow rules: {exc.code}")

    index = body.milestone_index
    try:
        if body.action == "create_and_fund":
            if agreement.escrow_state is not None:
                raise conflict("already_funded", "escrow already exists")
            if agreement.status != "ready_to_fund":
                raise conflict("not_ready", "both parties must approve the current version first")
            v = version_row(db, agreement, agreement.current_version)
            d = v.document
            state = escrow_rules.create_and_fund(
                actor=wallet, client=agreement.client_wallet, freelancer=agreement.freelancer_wallet,
                mint=d["mint"], agreement_id_hex=uuid.UUID(agreement.id).bytes.hex(), agreement_hash=v.hash,
                version=v.version, total_amount=int(d["total_amount"]),
                review_window_secs=d["review_window_secs"], grace_period_secs=d["grace_period_secs"],
                revision_extension_secs=d["revision_extension_secs"],
                milestones=[{"amount": int(m["amount"]), "deadline": m["deadline"],
                             "criteria_count": len(m["acceptance_criteria"])} for m in d["milestones"]],
                now=now,
            )
            agreement.funded_version = v.version
            agreement.status = "funded"
        else:
            if agreement.escrow_state is None:
                raise conflict("not_funded", "escrow has not been created")
            state = EscrowState.from_dict(agreement.escrow_state)
            params: dict = {}
            if body.action == "accept_agreement":
                params = {
                    "expected_hash": body.expected_hash or state.agreement_hash,
                    "expected_version": body.expected_version if body.expected_version is not None else state.version,
                }
            elif body.action == "cancel_before_accept":
                params = {}
            else:
                if index is None:
                    raise bad_request("missing_index", "milestone_index is required")
                params = {"index": index}
                if body.action == "submit_milestone":
                    sub = db.get(Submission, body.submission_id or "")
                    if sub is None or sub.agreement_id != agreement.id or sub.milestone_index != index:
                        raise bad_request("unknown_submission", "submission_id does not match this milestone")
                    params["submission_hash"] = sub.content_hash
                elif body.action == "reject_milestone":
                    rej = db.get(Rejection, body.rejection_id or "")
                    if rej is None or rej.agreement_id != agreement.id or rej.milestone_index != index:
                        raise bad_request("unknown_rejection", "rejection_id does not match this milestone")
                    params["criterion_index"] = rej.criterion_index
                    params["reason_hash"] = rej.reason_hash
            state, _payout = escrow_rules.apply(state, body.action, wallet, now, **params)
    except escrow_rules.RuleError as exc:
        raise rule_error(exc)

    agreement.escrow_state = state.to_dict()
    agreement.escrow_synced_at = now
    agreement.vault_balance = str(state.unsettled_total())  # simulated balance, no real tokens
    db.add(ChainEvent(agreement_id=agreement.id, signature=None, instruction=body.action,
                      milestone_index=index, simulated=True, actor=wallet, at=now))
    db.commit()
    return serialize(db, agreement)


# ---- Submissions, rejections, advisory -----------------------------------------------------


def _funded_doc(db: Session, agreement: Agreement) -> dict:
    if agreement.funded_version is None or agreement.escrow_state is None:
        raise conflict("not_funded", "the escrow is not funded")
    return version_row(db, agreement, agreement.funded_version).document


def _milestone_status(agreement: Agreement, index: int) -> str:
    ms = agreement.escrow_state["milestones"]
    if not 0 <= index < len(ms):
        raise not_found("milestone not found")
    return ms[index]["status"]


class SubmissionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    links: list[str] = Field(min_length=1, max_length=10)
    notes: str = Field(default="", max_length=4000)


@router.post("/agreements/{agreement_id}/milestones/{index}/submissions")
def create_submission(
    agreement_id: str,
    index: int,
    body: SubmissionRequest,
    wallet: str = Depends(current_wallet),
    db: Session = Depends(get_db),
    now: int = Depends(get_now),
):
    agreement, role = get_for_party(db, agreement_id, wallet)
    if role != "freelancer":
        raise forbidden("only the freelancer can submit evidence")
    _funded_doc(db, agreement)
    if agreement.escrow_state["status"] != "Active":
        raise conflict("InvalidEscrowStatus", "escrow is not active")
    if _milestone_status(agreement, index) != "Pending":
        raise conflict("InvalidMilestoneState", "milestone is not awaiting a submission")
    for link in body.links:
        try:
            validate_url(link)
        except EvidenceError as exc:
            raise bad_request("invalid_link", f"{link[:100]}: {exc}")
    sub_id = str(uuid.uuid4())
    canonical, digest = canonical_record(
        {"agreement_id": agreement.id, "milestone_index": index, "submission_id": sub_id,
         "links": body.links, "notes": body.notes}
    )
    db.add(Submission(id=sub_id, agreement_id=agreement.id, milestone_index=index, links=body.links,
                      notes=body.notes, canonical=canonical, content_hash=digest, created_at=now))
    db.commit()
    return {"submission_id": sub_id, "content_hash": digest}


class RejectionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    criterion_id: str = Field(pattern=r"^m[0-4]-c[0-9]{1,2}$")
    explanation: str = Field(min_length=10, max_length=4000)


@router.post("/agreements/{agreement_id}/milestones/{index}/rejections")
def create_rejection(
    agreement_id: str,
    index: int,
    body: RejectionRequest,
    wallet: str = Depends(current_wallet),
    db: Session = Depends(get_db),
    now: int = Depends(get_now),
):
    agreement, role = get_for_party(db, agreement_id, wallet)
    if role != "client":
        raise forbidden("only the client can reject a submission")
    doc = _funded_doc(db, agreement)
    if _milestone_status(agreement, index) != "Submitted":
        raise conflict("InvalidMilestoneState", "milestone has no submission under review")
    criteria = [c["id"] for c in doc["milestones"][index]["acceptance_criteria"]]
    if body.criterion_id not in criteria:
        raise bad_request("invalid_criterion", "criterion does not belong to this milestone")
    rej_id = str(uuid.uuid4())
    canonical, digest = canonical_record(
        {"agreement_id": agreement.id, "milestone_index": index, "rejection_id": rej_id,
         "criterion_id": body.criterion_id, "explanation": body.explanation}
    )
    criterion_index = criteria.index(body.criterion_id)
    db.add(Rejection(id=rej_id, agreement_id=agreement.id, milestone_index=index, criterion_id=body.criterion_id,
                     criterion_index=criterion_index, explanation=body.explanation, canonical=canonical,
                     reason_hash=digest, created_at=now))
    db.commit()
    return {"rejection_id": rej_id, "reason_hash": digest, "criterion_index": criterion_index}


@router.post("/submissions/{submission_id}/advisory")
def create_advisory(
    submission_id: str, wallet: str = Depends(current_wallet), db: Session = Depends(get_db), now: int = Depends(get_now)
):
    sub = db.get(Submission, submission_id)
    if sub is None:
        raise not_found("submission not found")
    agreement, _ = get_for_party(db, sub.agreement_id, wallet)
    doc = _funded_doc(db, agreement)
    criteria = [{"id": c["id"], "text": c["text"]} for c in doc["milestones"][sub.milestone_index]["acceptance_criteria"]]
    evidence = collect_evidence(sub.links)
    try:
        verdicts, model = build_advisory(get_provider(), criteria=criteria, evidence=evidence, notes=sub.notes)
    except (AIOutputInvalid, AIProviderError) as exc:
        raise ai_error(exc)
    report = {
        "submission_id": sub.id,
        "generated_at": now,
        "model": model,
        "evidence": [e.public() for e in evidence],
        "criteria": verdicts,
        "disclaimer": DISCLAIMER,
    }
    db.add(Advisory(submission_id=sub.id, agreement_id=agreement.id, report=report, created_at=now))
    db.commit()
    return report
