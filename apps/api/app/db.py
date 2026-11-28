"""SQLite persistence (off-chain mirror). The Solana chain is the source of truth for funds."""

from __future__ import annotations

import time
import uuid

from sqlalchemy import (
    JSON,
    Boolean,
    ForeignKey,
    Integer,
    String,
    Text,
    UniqueConstraint,
    create_engine,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship, sessionmaker

from app.config import settings


def now_ts() -> int:
    return int(time.time())


def new_id() -> str:
    return str(uuid.uuid4())


class Base(DeclarativeBase):
    pass


class AuthNonce(Base):
    __tablename__ = "auth_nonces"
    nonce: Mapped[str] = mapped_column(String(64), primary_key=True)
    wallet: Mapped[str] = mapped_column(String(64), index=True)
    message: Mapped[str] = mapped_column(Text)
    expires_at: Mapped[int] = mapped_column(Integer)
    used: Mapped[bool] = mapped_column(Boolean, default=False)


class Agreement(Base):
    __tablename__ = "agreements"
    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    execution_mode: Mapped[str] = mapped_column(String(16))  # "devnet" | "simulated" (immutable)
    status: Mapped[str] = mapped_column(String(16), default="draft")
    client_wallet: Mapped[str] = mapped_column(String(64), index=True)
    freelancer_wallet: Mapped[str] = mapped_column(String(64), index=True)
    current_version: Mapped[int] = mapped_column(Integer, default=1)
    funded_version: Mapped[int | None] = mapped_column(Integer, nullable=True)
    escrow_pda: Mapped[str | None] = mapped_column(String(64), nullable=True)
    escrow_state: Mapped[dict | None] = mapped_column(JSON, nullable=True)  # mirror
    escrow_synced_at: Mapped[int | None] = mapped_column(Integer, nullable=True)
    vault_balance: Mapped[str | None] = mapped_column(String(32), nullable=True)
    created_at: Mapped[int] = mapped_column(Integer, default=now_ts)

    versions: Mapped[list["AgreementVersion"]] = relationship(
        back_populates="agreement", order_by="AgreementVersion.version", cascade="all, delete-orphan"
    )


class AgreementVersion(Base):
    """Immutable once written."""

    __tablename__ = "agreement_versions"
    __table_args__ = (UniqueConstraint("agreement_id", "version"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    agreement_id: Mapped[str] = mapped_column(ForeignKey("agreements.id"), index=True)
    version: Mapped[int] = mapped_column(Integer)
    document: Mapped[dict] = mapped_column(JSON)
    canonical: Mapped[str] = mapped_column(Text)
    hash: Mapped[str] = mapped_column(String(64))
    created_by: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[int] = mapped_column(Integer, default=now_ts)

    agreement: Mapped[Agreement] = relationship(back_populates="versions")


class Approval(Base):
    __tablename__ = "approvals"
    __table_args__ = (UniqueConstraint("agreement_id", "version", "role"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    agreement_id: Mapped[str] = mapped_column(ForeignKey("agreements.id"), index=True)
    version: Mapped[int] = mapped_column(Integer)
    hash: Mapped[str] = mapped_column(String(64))
    role: Mapped[str] = mapped_column(String(16))
    wallet: Mapped[str] = mapped_column(String(64))
    signature: Mapped[str] = mapped_column(String(128))
    created_at: Mapped[int] = mapped_column(Integer, default=now_ts)


class Submission(Base):
    __tablename__ = "submissions"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    agreement_id: Mapped[str] = mapped_column(ForeignKey("agreements.id"), index=True)
    milestone_index: Mapped[int] = mapped_column(Integer)
    links: Mapped[list] = mapped_column(JSON)
    notes: Mapped[str] = mapped_column(Text)
    canonical: Mapped[str] = mapped_column(Text)
    content_hash: Mapped[str] = mapped_column(String(64), index=True)
    onchain: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[int] = mapped_column(Integer, default=now_ts)


class Rejection(Base):
    __tablename__ = "rejections"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    agreement_id: Mapped[str] = mapped_column(ForeignKey("agreements.id"), index=True)
    milestone_index: Mapped[int] = mapped_column(Integer)
    criterion_id: Mapped[str] = mapped_column(String(16))
    criterion_index: Mapped[int] = mapped_column(Integer)
    explanation: Mapped[str] = mapped_column(Text)
    canonical: Mapped[str] = mapped_column(Text)
    reason_hash: Mapped[str] = mapped_column(String(64), index=True)
    onchain: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[int] = mapped_column(Integer, default=now_ts)


class Advisory(Base):
    __tablename__ = "advisories"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    submission_id: Mapped[str] = mapped_column(ForeignKey("submissions.id"), index=True)
    agreement_id: Mapped[str] = mapped_column(ForeignKey("agreements.id"), index=True)
    report: Mapped[dict] = mapped_column(JSON)
    created_at: Mapped[int] = mapped_column(Integer, default=now_ts)


class RecoveryRecord(Base):
    """Audit trail for data restored after a database loss (scripts/restore_agreement.py).

    Additive table: it never changes how other rows are validated. It exists so restored data is
    never mistaken for original history, e.g. approvals re-signed at recovery time.
    """

    __tablename__ = "recovery_records"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    agreement_id: Mapped[str] = mapped_column(ForeignKey("agreements.id"), index=True)
    kind: Mapped[str] = mapped_column(String(48))  # agreement_restored | approval_reconfirmation | ...
    detail: Mapped[dict] = mapped_column(JSON)
    created_at: Mapped[int] = mapped_column(Integer, default=now_ts)


class ChainEvent(Base):
    """A verified devnet transaction (signature set) or a simulated action (signature NULL)."""

    __tablename__ = "chain_events"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    agreement_id: Mapped[str] = mapped_column(ForeignKey("agreements.id"), index=True)
    signature: Mapped[str | None] = mapped_column(String(128), unique=True, nullable=True)
    instruction: Mapped[str] = mapped_column(String(32))
    milestone_index: Mapped[int | None] = mapped_column(Integer, nullable=True)
    simulated: Mapped[bool] = mapped_column(Boolean)
    actor: Mapped[str] = mapped_column(String(64))
    at: Mapped[int] = mapped_column(Integer)


def make_engine(url: str):
    kwargs = {"connect_args": {"check_same_thread": False}} if url.startswith("sqlite") else {}
    return create_engine(url, **kwargs)


engine = make_engine(settings.database_url)
SessionLocal = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)


def init_db(bind=None) -> None:
    Base.metadata.create_all(bind or engine)


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
