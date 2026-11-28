"""Wallet sign-in: one-time, short-lived, domain-bound nonces signed with the wallet (Ed25519).

No passwords. The signed message authorizes nothing on-chain.
"""

from __future__ import annotations

import hashlib
import secrets
from dataclasses import dataclass
from datetime import datetime, timezone

import base58
import jwt
from fastapi import Depends, Header
from nacl.exceptions import BadSignatureError
from nacl.signing import VerifyKey
from sqlalchemy.orm import Session

from app.clock import get_now
from app.config import local_demo_enabled, settings
from app.db import AuthNonce
from app.errors import not_configured, not_found, unauthorized
from app.schemas.agreement import is_valid_pubkey

NONCE_TTL_SECS = 300
TOKEN_TTL_SECS = 12 * 3600
JWT_ISSUER = "bountymind"
JWT_AUDIENCE = "bountymind-api"


def _iso(ts: int) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def build_login_message(wallet: str, nonce: str, issued_at: int, expires_at: int) -> str:
    return (
        f"{settings.auth_domain} wants you to sign in to BountyMind with your Solana account:\n"
        f"{wallet}\n"
        "\n"
        "Sign in to BountyMind. This signature proves wallet ownership and does not authorize "
        "any transaction or payment.\n"
        "\n"
        f"URI: http://{settings.auth_domain}\n"
        "Network: devnet\n"
        f"Nonce: {nonce}\n"
        f"Issued At: {_iso(issued_at)}\n"
        f"Expiration Time: {_iso(expires_at)}"
    )


def verify_wallet_signature(wallet: str, message: str, signature_b58: str) -> bool:
    try:
        key = VerifyKey(base58.b58decode(wallet))
        sig = base58.b58decode(signature_b58)
        if len(sig) != 64:
            return False
        key.verify(message.encode("utf-8"), sig)
        return True
    except (BadSignatureError, ValueError, TypeError):
        return False


def _require_secret() -> str:
    if len(settings.jwt_secret) < 32:
        raise not_configured("JWT_SECRET is not configured")
    return settings.jwt_secret


def issue_nonce(db: Session, wallet: str, now: int) -> AuthNonce:
    nonce = secrets.token_urlsafe(24)
    expires = now + NONCE_TTL_SECS
    row = AuthNonce(
        nonce=nonce, wallet=wallet, message=build_login_message(wallet, nonce, now, expires), expires_at=expires
    )
    db.add(row)
    db.commit()
    return row


def verify_login(db: Session, wallet: str, message: str, signature: str, now: int) -> tuple[str, int]:
    secret = _require_secret()
    row = db.query(AuthNonce).filter(AuthNonce.wallet == wallet, AuthNonce.message == message).first()
    if row is None:
        raise unauthorized("unknown sign-in message")
    if row.used:
        raise unauthorized("sign-in message already used")
    # Consume the nonce on every attempt, successful or not.
    row.used = True
    db.commit()
    if now > row.expires_at:
        raise unauthorized("sign-in message expired")
    if not verify_wallet_signature(wallet, message, signature):
        raise unauthorized("invalid wallet signature")
    expires = now + TOKEN_TTL_SECS
    token = jwt.encode(
        {"sub": wallet, "iat": now, "exp": expires, "iss": JWT_ISSUER, "aud": JWT_AUDIENCE},
        secret,
        algorithm="HS256",
    )
    return token, expires


@dataclass(frozen=True)
class SessionInfo:
    wallet: str
    demo: bool  # True only for local no-wallet demo sessions (LOCAL_DEMO=true)


# ---- Local demo identities -------------------------------------------------------------------
# Fixed placeholder addresses derived from a label hash. Nobody holds a key for them, the
# backend stores no key for them, and they can only take part in SIMULATED agreements.
DEMO_ROLES = ("client", "freelancer")


def demo_identity(role: str) -> str:
    digest = hashlib.sha256(f"bountymind-local-demo-{role}-not-a-real-wallet".encode()).digest()
    return base58.b58encode(digest).decode("ascii")


def is_demo_identity(wallet: str) -> bool:
    return wallet in {demo_identity(r) for r in DEMO_ROLES}


def issue_demo_token(role: str, now: int) -> tuple[str, str, int]:
    if not local_demo_enabled():
        raise not_found()
    if role not in DEMO_ROLES:
        raise unauthorized("unknown demo role")
    wallet = demo_identity(role)
    expires = now + TOKEN_TTL_SECS
    token = jwt.encode(
        {"sub": wallet, "iat": now, "exp": expires, "iss": JWT_ISSUER, "aud": JWT_AUDIENCE, "demo": True},
        _require_secret(),
        algorithm="HS256",
    )
    return token, wallet, expires


def current_session(authorization: str | None = Header(default=None), now: int = Depends(get_now)) -> SessionInfo:
    if not authorization or not authorization.startswith("Bearer "):
        raise unauthorized()
    try:
        claims = jwt.decode(
            authorization[len("Bearer ") :],
            _require_secret(),
            algorithms=["HS256"],
            audience=JWT_AUDIENCE,
            issuer=JWT_ISSUER,
            # Time claims are checked below against the app clock (single source of time).
            options={"verify_exp": False, "verify_iat": False, "verify_nbf": False, "require": ["exp", "iat", "sub"]},
        )
    except jwt.PyJWTError:
        raise unauthorized("invalid token")
    if int(claims["exp"]) < now:
        raise unauthorized("token expired")
    if int(claims["iat"]) > now + 60:
        raise unauthorized("token issued in the future")
    wallet = claims.get("sub", "")
    if not is_valid_pubkey(wallet):
        raise unauthorized("invalid token subject")
    demo = claims.get("demo") is True
    if demo and (not local_demo_enabled() or not is_demo_identity(wallet)):
        raise unauthorized("local demo sessions are disabled")
    if not demo and is_demo_identity(wallet):
        raise unauthorized("invalid token subject")
    return SessionInfo(wallet=wallet, demo=demo)


def current_wallet(session: SessionInfo = Depends(current_session)) -> str:
    return session.wallet
