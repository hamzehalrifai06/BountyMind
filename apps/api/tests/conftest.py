"""Test fixtures. Everything is local: temp SQLite, fake AI provider, fake chain reader, fixed clock.

Wallet keypairs here are throwaway test keys generated in memory for each test run.
"""

from __future__ import annotations

import hashlib
import os
import tempfile
from pathlib import Path

import base58

_TMP = Path(tempfile.mkdtemp(prefix="bountymind-test-"))
os.environ["DATABASE_URL"] = f"sqlite:///{(_TMP / 'test.db').as_posix()}"
os.environ["JWT_SECRET"] = "test-secret-" + "x" * 40
os.environ["AUTH_DOMAIN"] = "localhost:3000"


def _key(label: str) -> str:
    return base58.b58encode(hashlib.sha256(label.encode()).digest()).decode()


TEST_PROGRAM_ID = _key("bountymind-test-program")
TEST_MINT = _key("bountymind-test-mint")
os.environ["BOUNTYMIND_PROGRAM_ID"] = TEST_PROGRAM_ID
os.environ["BOUNTYMIND_TOKEN_MINT"] = TEST_MINT
# Blank every AI setting so a developer's .env can never make tests reach a paid API.
# (load_dotenv does not override variables that are already set.)
for _name in ("AI_API_KEY", "AI_MODEL", "AI_BASE_URL", "ARCHITECT_API_KEY", "ARCHITECT_MODEL",
              "ARCHITECT_BASE_URL", "ARCHITECT_CAP_USD", "ARCHITECT_MIN_ATTEMPT_USD",
              "ARCHITECT_TIMEOUT_SECS", "ARCHITECT_STRUCTURED_OUTPUT"):
    os.environ[_name] = ""
os.environ["LOCAL_DEMO"] = "false"
os.environ["LOCAL_DEMO_ALLOW_REAL_AI"] = "false"
os.environ["AI_PROVIDER"] = "architect"

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from nacl.signing import SigningKey  # noqa: E402

from app.ai.provider import set_provider_override  # noqa: E402
from app.clock import get_now  # noqa: E402
from app.db import Base, engine  # noqa: E402
from app.main import app  # noqa: E402
from app.solana import rpc  # noqa: E402

T0 = 1_800_000_000  # fixed "now" for deterministic tests


class Clock:
    def __init__(self, t: int = T0):
        self.t = t

    def __call__(self) -> int:
        return self.t

    def advance(self, secs: int) -> None:
        self.t += secs


class Wallet:
    """Throwaway in-memory test wallet."""

    def __init__(self):
        self._sk = SigningKey.generate()
        self.address = base58.b58encode(bytes(self._sk.verify_key)).decode()

    def sign(self, message: str) -> str:
        return base58.b58encode(self._sk.sign(message.encode("utf-8")).signature).decode()


class FakeProvider:
    model = "fake-model"

    def __init__(self):
        self.replies: list = []
        self.calls: list[tuple[str, str]] = []

    def complete_json(self, system: str, user: str, **_kwargs):
        self.calls.append((system, user))
        if not self.replies:
            raise AssertionError("FakeProvider has no reply queued")
        reply = self.replies.pop(0)
        return reply(system, user) if callable(reply) else reply


class FakeChain:
    def __init__(self):
        self.transactions: dict[str, dict] = {}
        self.accounts: dict[str, tuple[str, bytes]] = {}
        self.balances: dict[str, int] = {}

    def get_transaction(self, signature):
        return self.transactions.get(signature)

    def get_account(self, address):
        return self.accounts.get(address)

    def get_token_balance(self, address):
        return self.balances.get(address)


@pytest.fixture()
def clock():
    c = Clock()
    app.dependency_overrides[get_now] = c
    yield c
    app.dependency_overrides.pop(get_now, None)


@pytest.fixture()
def provider():
    p = FakeProvider()
    set_provider_override(p)
    yield p
    set_provider_override(None)


@pytest.fixture(autouse=True)
def _offline_chain(monkeypatch):
    """No test may ever reach a real RPC: default to an empty fake chain (the `chain` fixture
    replaces it with one the test populates)."""
    monkeypatch.setattr(rpc, "_reader", FakeChain())


@pytest.fixture()
def chain(monkeypatch):
    c = FakeChain()
    monkeypatch.setattr(rpc, "_reader", c)
    return c


@pytest.fixture()
def client(clock):
    Base.metadata.drop_all(engine)
    Base.metadata.create_all(engine)
    with TestClient(app) as c:
        yield c


def login(client: TestClient, wallet: Wallet) -> dict[str, str]:
    r = client.post("/auth/nonce", json={"wallet": wallet.address})
    assert r.status_code == 200, r.text
    msg = r.json()["message"]
    r = client.post("/auth/verify", json={"wallet": wallet.address, "message": msg, "signature": wallet.sign(msg)})
    assert r.status_code == 200, r.text
    return {"Authorization": f"Bearer {r.json()['access_token']}"}


@pytest.fixture()
def parties(client):
    c, f, s = Wallet(), Wallet(), Wallet()
    return {
        "client": (c, login(client, c)),
        "freelancer": (f, login(client, f)),
        "stranger": (s, login(client, s)),
    }
