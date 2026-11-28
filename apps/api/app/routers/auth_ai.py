"""Authentication and AI endpoints."""

from __future__ import annotations

import uuid
from typing import Literal

from fastapi import APIRouter, Depends
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy.orm import Session

from app.ai.agreements import AIOutputInvalid, DraftAssemblyError, DraftRequest, check_agreement, draft_agreement
from app.ai.provider import AIProviderError, get_provider
from app.auth import current_wallet, issue_demo_token, issue_nonce, verify_login
from app.clock import get_now
from app.db import get_db
from app.ai.http import ai_error
from app.errors import bad_request, forbidden
from app.schemas.agreement import AgreementDocument, is_valid_pubkey
from app.services import drafting_mint

router = APIRouter()


class NonceRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    wallet: str


class VerifyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    wallet: str
    message: str = Field(max_length=2000)
    signature: str = Field(max_length=128)


@router.post("/auth/nonce")
def auth_nonce(body: NonceRequest, db: Session = Depends(get_db), now: int = Depends(get_now)):
    if not is_valid_pubkey(body.wallet):
        raise bad_request("invalid_wallet", "wallet must be a base58 Solana public key")
    row = issue_nonce(db, body.wallet, now)
    return {"nonce": row.nonce, "message": row.message, "expires_at": row.expires_at}


@router.post("/auth/verify")
def auth_verify(body: VerifyRequest, db: Session = Depends(get_db), now: int = Depends(get_now)):
    token, expires = verify_login(db, body.wallet, body.message, body.signature, now)
    return {"access_token": token, "token_type": "bearer", "expires_at": expires}


class DemoLoginRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    role: Literal["client", "freelancer"]


@router.post("/auth/demo")
def auth_demo(body: DemoLoginRequest, now: int = Depends(get_now)):
    """LOCAL DEMO ONLY (LOCAL_DEMO=true, never in production): no-wallet session for a fixed
    placeholder identity that can only use SIMULATED agreements. 404 when disabled."""
    token, wallet, expires = issue_demo_token(body.role, now)
    return {"access_token": token, "token_type": "bearer", "expires_at": expires, "wallet": wallet,
            "role": body.role, "demo": True}


class CheckRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    document: dict


_ai_errors = ai_error


@router.post("/ai/draft")
def ai_draft(body: DraftRequest, wallet: str = Depends(current_wallet)):
    if body.client_wallet != wallet:
        raise forbidden("only the client can draft an agreement for themselves")
    for w in (body.client_wallet, body.freelancer_wallet):
        if not is_valid_pubkey(w):
            raise bad_request("invalid_wallet", "wallets must be base58 Solana public keys")
    if body.client_wallet == body.freelancer_wallet:
        raise bad_request("same_party", "client and freelancer must be different wallets")
    # Drafting is off-chain: it never depends on Devnet configuration. Without a valid real mint
    # the draft names the simulated mint, which can only become a simulated agreement.
    mint = drafting_mint()
    provider = get_provider()
    try:
        doc, issues, questions = draft_agreement(provider, body, agreement_id=str(uuid.uuid4()), mint=mint)
    except (AIOutputInvalid, AIProviderError, DraftAssemblyError) as exc:
        raise _ai_errors(exc)
    return {
        "document": doc.model_dump(mode="json"),
        "issues": [i.model_dump() for i in issues],
        "questions": questions,
        "model": provider.model,
    }


@router.post("/ai/check")
def ai_check(body: CheckRequest, wallet: str = Depends(current_wallet)):
    try:
        doc = AgreementDocument.model_validate(body.document)
    except ValidationError as exc:
        raise bad_request("invalid_document", exc.errors()[0]["msg"])
    if wallet not in (doc.client_wallet, doc.freelancer_wallet):
        raise forbidden("only a party to the agreement can check it")
    try:
        issues = check_agreement(get_provider(), doc)
    except (AIOutputInvalid, AIProviderError) as exc:
        raise _ai_errors(exc)
    return {"issues": [i.model_dump() for i in issues]}
