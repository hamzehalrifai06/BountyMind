"""AI drafting is independent of Devnet configuration; real on-chain actions are not.

Covers: simulated-mint drafting, placeholder/invalid configuration reporting, error attribution
(configuration and deterministic failures are never `ai_invalid_output`), and the
one-attempt-per-operation budget guard. No network, no paid calls.
"""

from __future__ import annotations

import dataclasses
import os

import base58
import httpx
import pytest
from conftest import TEST_MINT, TEST_PROGRAM_ID, FakeProvider
from helpers import ai_reply_for, draft_request

import app.main as main_mod
import app.routers.agreements as agreements_router
import app.services as services_mod
from app.ai.agreements import AIOutputInvalid, DraftAssemblyError, DraftRequest, build_document, draft_agreement
from app.ai.agreements import _DraftOutput
from app.ai.http import ai_error
from app.ai.provider import ArchitectProvider, OperationBudget
from app.config import architect_config, is_usable_pubkey, settings
from app.services import SIMULATED_MINT

PLACEHOLDER_MINT = "replace-with-devnet-test-mint-address"
PLACEHOLDER_PROGRAM = "replace-with-deployed-program-id"
SYSTEM_PROGRAM = "11111111111111111111111111111111"
AID = "0f8b6f0e-5a7c-4c1e-9d0b-2b6a1f3e4c5d"


def use_settings(monkeypatch, **changes):
    """Swap the frozen settings snapshot everywhere it is read."""
    new = dataclasses.replace(settings, **changes)
    for mod in (services_mod, agreements_router, main_mod):
        monkeypatch.setattr(mod, "settings", new)
    return new


def draft(client, parties, provider, n=1):
    (c, ch), (f, _) = parties["client"], parties["freelancer"]
    body = draft_request(c.address, f.address, n)
    provider.replies.append(ai_reply_for(body))
    return client.post("/ai/draft", json=body, headers=ch)


def fake_sig() -> str:
    return base58.b58encode(os.urandom(64)).decode()


# ------------------------------------------------------------------ 1-2: drafting is independent


def test_draft_uses_simulated_mint_when_real_mint_unset(client, parties, provider, monkeypatch):
    use_settings(monkeypatch, token_mint="", program_id="")
    r = draft(client, parties, provider)
    assert r.status_code == 200, r.text
    assert r.json()["document"]["mint"] == SIMULATED_MINT


@pytest.mark.parametrize("mint", ["", PLACEHOLDER_MINT, SYSTEM_PROGRAM, "not base58 !!"])
@pytest.mark.parametrize("program_id", ["", PLACEHOLDER_PROGRAM, SYSTEM_PROGRAM])
def test_draft_never_needs_devnet_configuration(client, parties, provider, monkeypatch, mint, program_id):
    use_settings(monkeypatch, token_mint=mint, program_id=program_id)
    r = draft(client, parties, provider)
    assert r.status_code == 200, r.text
    assert r.json()["document"]["mint"] == SIMULATED_MINT


def test_draft_uses_the_real_mint_when_valid_even_without_program_id(client, parties, provider, monkeypatch):
    use_settings(monkeypatch, token_mint=TEST_MINT, program_id=PLACEHOLDER_PROGRAM)
    r = draft(client, parties, provider)
    assert r.status_code == 200 and r.json()["document"]["mint"] == TEST_MINT


def test_simulated_agreement_created_from_simulated_mint_draft(client, parties, provider, monkeypatch):
    use_settings(monkeypatch, token_mint=PLACEHOLDER_MINT, program_id=PLACEHOLDER_PROGRAM)
    doc = draft(client, parties, provider).json()["document"]
    r = client.post("/agreements", json={"document": doc, "execution_mode": "simulated"}, headers=parties["client"][1])
    assert r.status_code == 200, r.text
    assert r.json()["chain"]["program_id"] is None  # placeholder program id is never exposed as real


# ------------------------------------------------------------------ 3: on-chain actions need real config


@pytest.mark.parametrize(
    "mint,program_id",
    [("", ""), (PLACEHOLDER_MINT, TEST_PROGRAM_ID), (TEST_MINT, PLACEHOLDER_PROGRAM), (SYSTEM_PROGRAM, TEST_PROGRAM_ID)],
)
def test_devnet_agreement_refused_without_valid_devnet_config(client, parties, provider, monkeypatch, mint, program_id):
    use_settings(monkeypatch, token_mint=mint, program_id=program_id)
    doc = draft(client, parties, provider).json()["document"]
    r = client.post("/agreements", json={"document": doc, "execution_mode": "devnet"}, headers=parties["client"][1])
    assert r.status_code == 503
    assert r.json()["detail"]["code"] == "not_configured"
    assert "Devnet is not configured" in r.json()["detail"]["message"]
    assert PLACEHOLDER_MINT not in r.text and PLACEHOLDER_PROGRAM not in r.text  # names only, never values


def test_simulated_mint_can_never_back_a_devnet_agreement(client, parties, provider, monkeypatch):
    use_settings(monkeypatch, token_mint="", program_id="")
    doc = draft(client, parties, provider).json()["document"]  # drafted with SIMULATED_MINT
    use_settings(monkeypatch, token_mint=TEST_MINT, program_id=TEST_PROGRAM_ID)  # Devnet now configured
    r = client.post("/agreements", json={"document": doc, "execution_mode": "devnet"}, headers=parties["client"][1])
    assert r.status_code == 400 and r.json()["detail"]["code"] == "simulated_mint"


def test_tx_and_sync_refuse_when_devnet_config_becomes_invalid(client, parties, provider, monkeypatch):
    use_settings(monkeypatch, token_mint=TEST_MINT, program_id=TEST_PROGRAM_ID)
    doc = draft(client, parties, provider).json()["document"]
    ch = parties["client"][1]
    ag = client.post("/agreements", json={"document": doc, "execution_mode": "devnet"}, headers=ch).json()
    for mint, program_id in ((PLACEHOLDER_MINT, TEST_PROGRAM_ID), (TEST_MINT, PLACEHOLDER_PROGRAM), ("", "")):
        use_settings(monkeypatch, token_mint=mint, program_id=program_id)
        r = client.post(f"/agreements/{ag['id']}/tx", json={"signature": fake_sig()}, headers=ch)
        assert r.status_code == 503 and r.json()["detail"]["code"] == "not_configured", r.text
        r = client.post(f"/agreements/{ag['id']}/sync", headers=ch)
        assert r.status_code == 503 and r.json()["detail"]["code"] == "not_configured", r.text
        r = client.get(f"/agreements/{ag['id']}", headers=ch)  # reading still works, no crash on bad config
        assert r.status_code == 200
        if program_id != TEST_PROGRAM_ID:  # no address is derived from a placeholder program id
            assert r.json()["chain"]["escrow_pda"] is None and r.json()["chain"]["program_id"] is None


def test_health_identifies_placeholder_devnet_config(client, monkeypatch):
    use_settings(monkeypatch, token_mint=PLACEHOLDER_MINT, program_id=SYSTEM_PROGRAM)
    h = client.get("/health")
    problems = h.json()["config_problems"]
    assert any(p.startswith("BOUNTYMIND_TOKEN_MINT is not a valid Solana public key") for p in problems)
    assert any(p.startswith("BOUNTYMIND_PROGRAM_ID is not a valid Solana public key") for p in problems)
    assert PLACEHOLDER_MINT not in h.text
    use_settings(monkeypatch, token_mint="", program_id="")
    problems = client.get("/health").json()["config_problems"]
    assert "BOUNTYMIND_TOKEN_MINT not set (Devnet actions disabled)" in problems


def test_pubkey_usability_rules():
    assert is_usable_pubkey(TEST_MINT) and is_usable_pubkey(SIMULATED_MINT)
    for bad in ("", PLACEHOLDER_MINT, SYSTEM_PROGRAM, "abc", "0OIl" * 11):
        assert not is_usable_pubkey(bad)


# ------------------------------------------------------------------ 4-5: attribution, no paid retries


def _req() -> DraftRequest:
    from conftest import Wallet

    return DraftRequest.model_validate(draft_request(Wallet().address, Wallet().address, 2))


def test_invalid_mint_is_a_configuration_error_before_any_ai_call():
    p = FakeProvider()
    with pytest.raises(DraftAssemblyError) as e:
        draft_agreement(p, _req(), agreement_id=AID, mint=PLACEHOLDER_MINT)
    assert e.value.field == "mint"
    assert p.calls == []  # no provider call at all
    api = ai_error(e.value)
    assert api.status_code == 503 and api.detail["code"] == "not_configured"
    assert api.detail["code"] != "ai_invalid_output"


def test_invalid_mint_never_reaches_architect(monkeypatch):
    monkeypatch.setenv("ARCHITECT_API_KEY", "sk-architect-test-not-real")
    monkeypatch.setenv("ARCHITECT_MODEL", "test-model")
    seen: list = []
    transport = httpx.MockTransport(lambda request: seen.append(request) or httpx.Response(500))
    provider = ArchitectProvider(architect_config(), transport=transport)
    with pytest.raises(DraftAssemblyError):
        draft_agreement(provider, _req(), agreement_id=AID, mint=PLACEHOLDER_MINT)
    assert seen == []  # zero HTTP requests -> zero spend


def test_deterministic_request_error_is_bad_request_not_ai_error():
    exc = DraftAssemblyError("milestones.0.deadline", "deadline is out of range")
    api = ai_error(exc)
    assert api.status_code == 400 and api.detail["code"] == "invalid_draft_request"


def test_assembly_attributes_errors_to_the_right_source():
    r = _req()
    out = _DraftOutput.model_validate(ai_reply_for(r.model_dump()))
    # Deterministic field invalid -> DraftAssemblyError, even with perfect AI output.
    with pytest.raises(DraftAssemblyError) as e:
        build_document(r, out, agreement_id=AID, mint=PLACEHOLDER_MINT)
    assert e.value.field == "mint"
    # AI-written field invalid (empty criterion text) with valid deterministic fields -> AI error.
    bad = ai_reply_for(r.model_dump())
    bad["milestones"][0]["acceptance_criteria"] = [""]
    with pytest.raises(AIOutputInvalid):
        build_document(r, _DraftOutput.model_validate(bad), agreement_id=AID, mint=TEST_MINT)


# ------------------------------------------------------------------ 6-7: budget guard


def test_metered_budget_allows_exactly_one_attempt():
    b = OperationBudget(limit_nanos=20_000_000, min_attempt_nanos=20_000_000, max_attempts=1)
    assert b.can_attempt()
    b.record(0, 20_000_000)  # even a free, settled attempt
    assert not b.can_attempt()


@pytest.mark.parametrize("charge", [None, 0, 3_000_000, 50_000_000])
def test_no_second_attempt_after_any_outcome(charge):
    b = OperationBudget(limit_nanos=20_000_000, max_attempts=1)
    b.record(charge, 20_000_000)
    assert not b.can_attempt()


def test_architect_budget_is_one_attempt_at_configured_cap(monkeypatch):
    monkeypatch.setenv("ARCHITECT_API_KEY", "sk-architect-test-not-real")
    monkeypatch.setenv("ARCHITECT_MODEL", "test-model")
    b = ArchitectProvider(architect_config()).new_budget()
    assert b.max_attempts == 1 and b.limit_nanos == 20_000_000


def test_unmetered_providers_are_unchanged():
    b = OperationBudget(limit_nanos=None)
    b.record(None, 0)
    assert b.can_attempt()  # offline demo / fakes never spend; their behaviour is unchanged


# ------------------------------------------------------------------ hardening: simulated mint never "real"


def test_simulated_mint_configured_as_real_mint_is_rejected(client, parties, provider, monkeypatch):
    use_settings(monkeypatch, token_mint=SIMULATED_MINT, program_id=TEST_PROGRAM_ID)
    assert services_mod.configured_mint() is None
    assert services_mod.devnet_ready() is False
    assert services_mod.document_mint("devnet") is None
    # Drafting still works through its explicit fallback.
    r = draft(client, parties, provider)
    assert r.status_code == 200 and r.json()["document"]["mint"] == SIMULATED_MINT
    # ...but no Devnet agreement can be created from it.
    r = client.post("/agreements", json={"document": r.json()["document"], "execution_mode": "devnet"},
                    headers=parties["client"][1])
    assert r.status_code == 503 and r.json()["detail"]["code"] == "not_configured"


def test_health_reports_simulated_mint_configuration_by_name_only(client, monkeypatch):
    use_settings(monkeypatch, token_mint=SIMULATED_MINT, program_id=TEST_PROGRAM_ID)
    h = client.get("/health")
    problems = h.json()["config_problems"]
    assert any(p.startswith("BOUNTYMIND_TOKEN_MINT is set to the built-in simulated mint") for p in problems)
    assert SIMULATED_MINT not in h.text  # name only, never the value


def test_devnet_version_update_refuses_simulated_mint(client, parties, provider, monkeypatch):
    use_settings(monkeypatch, token_mint=TEST_MINT, program_id=TEST_PROGRAM_ID)
    doc = draft(client, parties, provider).json()["document"]
    ch = parties["client"][1]
    ag = client.post("/agreements", json={"document": doc, "execution_mode": "devnet"}, headers=ch).json()
    v2 = {**doc, "version": 2, "mint": SIMULATED_MINT}
    r = client.post(f"/agreements/{ag['id']}/versions", json={"document": v2}, headers=ch)
    assert r.status_code == 400 and r.json()["detail"]["code"] == "simulated_mint", r.text
    # A legitimate new version with the real mint is still accepted.
    v2_ok = {**doc, "version": 2, "title": doc["title"] + " (revised)"}
    r = client.post(f"/agreements/{ag['id']}/versions", json={"document": v2_ok}, headers=ch)
    assert r.status_code == 200, r.text


# ------------------------------------------------------------------ hardening: attempt counted before sending


def _arch(monkeypatch, handler) -> ArchitectProvider:
    monkeypatch.setenv("ARCHITECT_API_KEY", "sk-architect-test-not-real")
    monkeypatch.setenv("ARCHITECT_MODEL", "test-model")
    monkeypatch.setenv("ARCHITECT_BASE_URL", "https://router.test.invalid/v1")
    return ArchitectProvider(architect_config(), transport=httpx.MockTransport(handler))


def test_unexpected_exception_while_sending_consumes_the_attempt(monkeypatch):
    calls: list = []

    def boom(request):
        calls.append(request)
        raise RuntimeError("unexpected failure inside the transport")

    p = _arch(monkeypatch, boom)
    budget = p.new_budget()
    with pytest.raises(RuntimeError):
        p.complete_json("system", "user", budget=budget)
    assert len(calls) == 1
    assert budget.attempts == 1 and not budget.can_attempt()
    assert budget.spent_nanos == 20_000_000  # whole cap stays reserved: never handed back
    with pytest.raises(Exception):
        p.complete_json("system", "user", budget=budget)  # refused locally, nothing sent
    assert len(calls) == 1


def test_unexpected_exception_ends_the_draft_after_one_request(monkeypatch):
    calls: list = []

    def boom(request):
        calls.append(request)
        raise RuntimeError("unexpected")

    with pytest.raises(RuntimeError):
        draft_agreement(_arch(monkeypatch, boom), _req(), agreement_id=AID, mint=TEST_MINT)
    assert len(calls) == 1


def test_successful_attempt_is_counted_once_with_its_real_charge(monkeypatch):
    r = _req()
    body = {"choices": [{"message": {"content": __import__("json").dumps(ai_reply_for(r.model_dump()))}}],
            "exchange": {"status": "settled", "charge": {"total_usd": 0.003}}}
    p = _arch(monkeypatch, lambda request: httpx.Response(200, json=body))
    budget = p.new_budget()
    p.complete_json("system", "user", budget=budget)
    assert budget.attempts == 1 and budget.spent_nanos == 3_000_000 and budget.pending is False
    budget.settle(0)  # a stray second settle must not change anything
    assert budget.attempts == 1 and budget.spent_nanos == 3_000_000 and budget.charges == [3_000_000]


def test_unknown_charge_keeps_full_reservation():
    b = OperationBudget(limit_nanos=20_000_000, max_attempts=1)
    b.begin(20_000_000)
    b.settle(None)
    assert b.spent_nanos == 20_000_000 and not b.reliable and not b.can_attempt()
