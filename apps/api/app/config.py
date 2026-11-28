"""Runtime configuration, loaded from environment variables (see .env.example).

Secrets are never hardcoded and never logged.
"""

from __future__ import annotations

import hashlib
import os
from dataclasses import dataclass, field
from decimal import ROUND_DOWN, Decimal, InvalidOperation
from pathlib import Path

import base58
from dotenv import load_dotenv

load_dotenv(Path(__file__).resolve().parents[1] / ".env")


@dataclass(frozen=True)
class Settings:
    app_env: str = field(default_factory=lambda: os.getenv("APP_ENV", "development"))
    database_url: str = field(default_factory=lambda: os.getenv("DATABASE_URL", "sqlite:///./bountymind.db"))
    cors_origins: tuple[str, ...] = field(
        default_factory=lambda: tuple(
            o.strip() for o in os.getenv("CORS_ORIGINS", "http://localhost:3000").split(",") if o.strip()
        )
    )
    # Auth
    jwt_secret: str = field(default_factory=lambda: os.getenv("JWT_SECRET", ""))
    auth_domain: str = field(default_factory=lambda: os.getenv("AUTH_DOMAIN", "localhost:3000"))
    # Solana
    solana_rpc_url: str = field(default_factory=lambda: os.getenv("SOLANA_RPC_URL", "https://api.devnet.solana.com"))
    program_id: str = field(default_factory=lambda: os.getenv("BOUNTYMIND_PROGRAM_ID", ""))
    token_mint: str = field(default_factory=lambda: os.getenv("BOUNTYMIND_TOKEN_MINT", ""))
    # AI provider: see architect_config() below (read at call time, never stored here).
    # Evidence fetching
    github_token: str = field(default_factory=lambda: os.getenv("GITHUB_TOKEN", ""), repr=False)

    def problems(self) -> list[str]:
        """Configuration problems, reported by name only (never values)."""
        issues = []
        if len(self.jwt_secret) < 32:
            issues.append("JWT_SECRET missing or shorter than 32 characters")
        issues.extend(self.devnet_problems())
        if ai_provider_name() == "architect":
            issues.extend(architect_config().problems())
        return issues

    def devnet_problems(self) -> list[str]:
        """Why real Devnet actions are unavailable (empty list = Devnet configured).

        Simulated agreements and AI drafting do not depend on these settings.
        """
        issues = []
        for name, value in (("BOUNTYMIND_PROGRAM_ID", self.program_id), ("BOUNTYMIND_TOKEN_MINT", self.token_mint)):
            if not value:
                issues.append(f"{name} not set (Devnet actions disabled)")
            elif value == SIMULATED_MINT:
                issues.append(
                    f"{name} is set to the built-in simulated mint, which is never a real Devnet value "
                    "(Devnet actions disabled)"
                )
            elif not is_usable_pubkey(value):
                issues.append(
                    f"{name} is not a valid Solana public key (placeholder or malformed value; Devnet actions disabled)"
                )
        return issues


# The System Program id: a valid base58 key, but never a valid BountyMind program or token mint.
_SYSTEM_PROGRAM_ID = "11111111111111111111111111111111"

# Deterministic, clearly-labelled placeholder mint for SIMULATED agreements and off-chain drafts.
# It is not a real token, is never accepted as the configured Devnet mint, and never goes on-chain.
SIMULATED_MINT = base58.b58encode(hashlib.sha256(b"bountymind-simulated-mint-not-a-real-token").digest()).decode()


def is_usable_pubkey(value: str) -> bool:
    """A base58 string that decodes to exactly 32 bytes and is not the System Program placeholder."""
    if not value or value == _SYSTEM_PROGRAM_ID:
        return False
    try:
        return len(base58.b58decode(value)) == 32
    except ValueError:
        return False


settings = Settings()


def local_demo_enabled() -> bool:
    """Local no-wallet demo sessions. OFF unless LOCAL_DEMO=true, and never in production.

    Read at call time so it cannot be left on by a stale settings snapshot.
    """
    if os.getenv("APP_ENV", "development").strip().lower() == "production":
        return False
    return os.getenv("LOCAL_DEMO", "false").strip().lower() == "true"


def ai_provider_name() -> str:
    return os.getenv("AI_PROVIDER", "architect").strip().lower()


def real_ai_allowed_in_demo() -> bool:
    """Explicit opt-in for real (paid) AI while LOCAL_DEMO=true. Off by default."""
    return os.getenv("LOCAL_DEMO_ALLOW_REAL_AI", "false").strip().lower() == "true"


# ---- Architect Inference -------------------------------------------------------------------

ARCHITECT_DEFAULT_BASE_URL = "https://router.inference.ai.exchange/v1"
DEFAULT_CAP_USD = "0.02"  # per user operation, all attempts together
MAX_CAP_USD = Decimal("0.10")  # hard ceiling; a larger configured cap is refused
DEFAULT_MIN_ATTEMPT_USD = "0.002"  # don't start a retry with less than this left
NANOS_PER_USD = 1_000_000_000


def _env(primary: str, fallback: str, default: str = "") -> str:
    """ARCHITECT_* is the official name; the older AI_* name is accepted as a fallback."""
    value = os.getenv(primary, "").strip()
    return value if value else os.getenv(fallback, default).strip()


def _usd_nanos(raw: str) -> int | None:
    try:
        d = Decimal(raw)
    except InvalidOperation:
        return None
    if not d.is_finite():
        return None
    return int((d * NANOS_PER_USD).to_integral_value(rounding=ROUND_DOWN))


@dataclass(frozen=True)
class ArchitectConfig:
    base_url: str
    api_key: str = field(repr=False)
    model: str
    cap_usd_raw: str
    min_attempt_usd_raw: str
    timeout_secs: float
    structured_output: str  # "json_schema" | "json_object"

    @property
    def cap_nanos(self) -> int:
        return _usd_nanos(self.cap_usd_raw) or 0

    @property
    def min_attempt_nanos(self) -> int:
        return _usd_nanos(self.min_attempt_usd_raw) or 0

    def problems(self) -> list[str]:
        """Problems by setting NAME only (never values)."""
        issues = []
        if not self.api_key:
            issues.append("ARCHITECT_API_KEY not set")
        if not self.model:
            issues.append("ARCHITECT_MODEL not set")
        if not self.base_url.startswith("https://"):
            issues.append("ARCHITECT_BASE_URL must be an https:// URL")
        cap = _usd_nanos(self.cap_usd_raw)
        if cap is None or cap <= 0:
            issues.append("ARCHITECT_CAP_USD must be a positive number")
        elif cap > MAX_CAP_USD * NANOS_PER_USD:
            issues.append(f"ARCHITECT_CAP_USD must not exceed {MAX_CAP_USD}")
        if _usd_nanos(self.min_attempt_usd_raw) is None:
            issues.append("ARCHITECT_MIN_ATTEMPT_USD must be a number")
        if not (1 <= self.timeout_secs <= 120):
            issues.append("ARCHITECT_TIMEOUT_SECS must be between 1 and 120")
        if self.structured_output not in ("json_schema", "json_object"):
            issues.append("ARCHITECT_STRUCTURED_OUTPUT must be json_schema or json_object")
        return issues


def architect_config() -> ArchitectConfig:
    """Read at call time (so tests and restarts never see a stale snapshot)."""
    try:
        timeout = float(os.getenv("ARCHITECT_TIMEOUT_SECS", "").strip() or "45")
    except ValueError:
        timeout = 0.0
    return ArchitectConfig(
        base_url=_env("ARCHITECT_BASE_URL", "AI_BASE_URL", ARCHITECT_DEFAULT_BASE_URL).rstrip("/"),
        api_key=_env("ARCHITECT_API_KEY", "AI_API_KEY"),
        model=_env("ARCHITECT_MODEL", "AI_MODEL"),
        cap_usd_raw=os.getenv("ARCHITECT_CAP_USD", "").strip() or DEFAULT_CAP_USD,
        min_attempt_usd_raw=os.getenv("ARCHITECT_MIN_ATTEMPT_USD", "").strip() or DEFAULT_MIN_ATTEMPT_USD,
        timeout_secs=timeout,
        structured_output=(os.getenv("ARCHITECT_STRUCTURED_OUTPUT", "").strip() or "json_schema").lower(),
    )
