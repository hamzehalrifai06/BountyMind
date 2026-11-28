"""R1 funding-integrity regressions (fake chain only; no RPC, no Devnet).

The window: a party could propose a new version after the escrow was funded on-chain but before
the backend recorded it, and the backend would then verify/record the funding against the wrong
(newer) version. Now:
- amendments are refused when an escrow exists on-chain (fail closed if the chain is unreadable)
- /tx and /sync bind the funding to the stored version the on-chain escrow commits to, by
  version + hash, with both parties' signed approvals re-verified
"""

from __future__ import annotations

import uuid

import pytest
from conftest import TEST_MINT, TEST_PROGRAM_ID, FakeChain
from test_devnet_verify import build_tx, fake_sig, funded_setup, post_tx, put_state  # noqa: F401

from app import escrow_rules
from app.db import Agreement, AgreementVersion, Approval, ChainEvent, SessionLocal
from app.routers.agreements import approval_message
from app.solana import rpc
from app.solana.pda import SYSTEM_PROGRAM_ID
from app.solana.rpc import ChainUnavailable


def make_state(s, *, agreement_hash, version, client=None, freelancer=None, mint=TEST_MINT, agreement_id_hex=None):
    a = s["create_args"]
    return escrow_rules.create_and_fund(
        actor=client or s["c"].address, client=client or s["c"].address, freelancer=freelancer or s["f"].address,
        mint=mint, agreement_id_hex=agreement_id_hex or a["agreement_id"], agreement_hash=agreement_hash,
        version=version, total_amount=a["total_amount"], review_window_secs=120, grace_period_secs=120,
        revision_extension_secs=120, milestones=a["milestones"], now=1_800_000_000,
    )


def propose_v2(client, s, headers=None):
    doc = dict(s["doc"], version=2, title=s["doc"]["title"] + " (revised)")
    return client.post(f"/agreements/{s['ag']['id']}/versions", json={"document": doc}, headers=headers or s["fh"])


def approve(client, s, version, digest, who):
    w, h = (s["c"], s["ch"]) if who == "client" else (s["f"], s["fh"])
    r = client.post(f"/agreements/{s['ag']['id']}/approve",
                    json={"version": version, "hash": digest, "signature": w.sign(approval_message(s["ag"]["id"], version, digest))},
                    headers=h)
    assert r.status_code == 200, r.text
    return r.json()


def get(client, s):
    return client.get(f"/agreements/{s['ag']['id']}", headers=s["ch"]).json()


def sync(client, s, headers=None):
    return client.post(f"/agreements/{s['ag']['id']}/sync", headers=headers or s["ch"])


def code(r):
    return r.json()["detail"]["code"]


def assert_unfunded(client, s):
    ag = get(client, s)
    assert ag["funded_version"] is None and ag["escrow"] is None and ag["status"] != "funded"
    assert not any(t["instruction"] in ("create_and_fund", "recovered_funding") for t in ag["transactions"])


def create_tx(chain, s, args=None):
    sig = fake_sig()
    chain.transactions[sig] = build_tx(sig, "create_and_fund", args or s["create_args"], s["create_accounts"],
                                       [s["c"].address])
    return sig


class DownChain(FakeChain):
    def get_account(self, address):
        raise ChainUnavailable("rpc down (test)")

    def get_transaction(self, signature):
        raise ChainUnavailable("rpc down (test)")


# ---- 1. normal flow unchanged --------------------------------------------------------------


def test_normal_flow_binds_v1(client, chain, funded_setup):
    s = funded_setup
    put_state(chain, s, s["state"])
    r = post_tx(client, s, create_tx(chain, s))
    assert r.status_code == 200, r.text
    ag = r.json()
    assert ag["status"] == "funded" and ag["funded_version"] == 1
    assert [t["instruction"] for t in ag["transactions"]] == ["create_and_fund"]
    r = sync(client, s, s["fh"])
    assert r.status_code == 200 and r.json()["funded_version"] == 1


def test_amendment_allowed_before_any_escrow(client, chain, funded_setup):
    r = propose_v2(client, funded_setup)
    assert r.status_code == 200, r.text
    assert r.json()["current_version"] == 2 and r.json()["status"] == "draft"


# ---- 2/3/13. amendment guard (R1-a) ----------------------------------------------------------


def test_amendment_refused_when_escrow_exists_onchain(client, chain, funded_setup):
    s = funded_setup
    put_state(chain, s, s["state"])  # funded on-chain, /tx never recorded
    r = propose_v2(client, s)
    assert r.status_code == 409 and code(r) == "escrow_exists", r.text
    r = propose_v2(client, s, s["ch"])  # the client too
    assert r.status_code == 409 and code(r) == "escrow_exists"
    ag = get(client, s)
    assert ag["current_version"] == 1 and len(ag["versions"]) == 1 and ag["status"] == "ready_to_fund"


def test_amendment_fails_closed_when_chain_unreadable(client, funded_setup, monkeypatch):
    s = funded_setup
    monkeypatch.setattr(rpc, "_reader", DownChain())
    r = propose_v2(client, s)
    assert r.status_code == 503 and code(r) == "chain_unavailable", r.text
    assert len(get(client, s)["versions"]) == 1


def test_system_owned_account_at_pda_does_not_block_amendment(client, chain, funded_setup):
    s = funded_setup
    chain.accounts[s["escrow"]] = (SYSTEM_PROGRAM_ID, b"")  # someone sent lamports to the PDA
    r = propose_v2(client, s)
    assert r.status_code == 200, r.text


def test_simulated_amendment_never_reads_chain(client, parties, provider, monkeypatch):
    from helpers import ai_reply_for, draft_request

    monkeypatch.setattr(rpc, "_reader", DownChain())
    (c, ch), (f, fh) = parties["client"], parties["freelancer"]
    req = draft_request(c.address, f.address, 2)
    provider.replies.append(ai_reply_for(req))
    doc = client.post("/ai/draft", json=req, headers=ch).json()["document"]
    r = client.post("/agreements", json={"document": doc, "execution_mode": "simulated"}, headers=ch)
    assert r.status_code == 200, r.text
    ag = r.json()
    v2 = dict(ag["versions"][0]["document"], version=2, title="changed")
    r = client.post(f"/agreements/{ag['id']}/versions", json={"document": v2}, headers=fh)
    assert r.status_code == 200, r.text


# ---- 4. race: v2 proposed while v1's funding was in flight ------------------------------------


def test_race_v2_created_then_v1_funding_lands_binds_v1(client, chain, funded_setup):
    s = funded_setup
    assert propose_v2(client, s).status_code == 200  # escrow not visible yet -> allowed
    put_state(chain, s, s["state"])  # v1's create_and_fund lands
    r = post_tx(client, s, create_tx(chain, s))
    assert r.status_code == 200, r.text
    ag = r.json()
    assert ag["status"] == "funded" and ag["funded_version"] == 1 and ag["current_version"] == 2
    assert propose_v2(client, s).status_code == 409  # no further amendment


def test_tx_before_escrow_visible_is_retryable(client, chain, funded_setup):
    s = funded_setup
    sig = create_tx(chain, s)  # transaction known, account not yet visible
    r = post_tx(client, s, sig)
    assert r.status_code == 409 and code(r) == "tx_not_confirmed", r.text
    assert_unfunded(client, s)
    put_state(chain, s, s["state"])
    assert post_tx(client, s, sig).status_code == 200


# ---- 5. recovery via /sync -------------------------------------------------------------------


@pytest.mark.parametrize("who", ["client", "freelancer"])
def test_sync_recovers_unrecorded_funding(client, chain, funded_setup, who):
    s = funded_setup
    put_state(chain, s, s["state"])
    r = sync(client, s, s["ch"] if who == "client" else s["fh"])
    assert r.status_code == 200, r.text
    ag = r.json()
    assert ag["status"] == "funded" and ag["funded_version"] == 1
    assert ag["chain"]["escrow_pda"] == s["escrow"] and ag["escrow"]["status"] == "AwaitingAcceptance"
    assert ag["escrow"]["vault_balance"] == ag["escrow"]["total_amount"]
    ev = ag["transactions"]
    assert len(ev) == 1 and ev[0]["instruction"] == "recovered_funding"
    assert ev[0]["signature"] is None and ev[0]["simulated"] is False and ev[0]["actor"] == s["c"].address
    r = propose_v2(client, s)
    assert r.status_code == 409 and code(r) == "already_funded"
    # The real create_and_fund signature can still be recorded afterwards.
    assert post_tx(client, s, create_tx(chain, s)).status_code == 200


def test_sync_without_escrow_is_not_funded(client, chain, funded_setup):
    r = sync(client, funded_setup)
    assert r.status_code == 409 and code(r) == "not_funded"
    assert_unfunded(client, funded_setup)


def test_sync_recovery_after_race_binds_v1(client, chain, funded_setup):
    s = funded_setup
    assert propose_v2(client, s).status_code == 200
    put_state(chain, s, s["state"])
    r = sync(client, s, s["fh"])
    assert r.status_code == 200 and r.json()["funded_version"] == 1


# ---- 6. on-chain version not approved by both ------------------------------------------------


def test_funding_of_unapproved_version_refused(client, chain, funded_setup):
    s = funded_setup
    v2 = propose_v2(client, s).json()["versions"][1]
    approve(client, s, 2, v2["hash"], "client")  # the freelancer never approves v2
    put_state(chain, s, make_state(s, agreement_hash=v2["hash"], version=2))
    args = dict(s["create_args"], agreement_hash=v2["hash"], version=2)
    for r in (sync(client, s), post_tx(client, s, create_tx(chain, s, args))):
        assert r.status_code == 409 and code(r) == "funded_version_unapproved", r.text
    assert_unfunded(client, s)


def test_forged_approval_row_does_not_count(client, chain, funded_setup):
    s = funded_setup
    v2 = propose_v2(client, s).json()["versions"][1]
    approve(client, s, 2, v2["hash"], "client")
    with SessionLocal() as db:  # database-level forgery: approval row without a valid signature
        db.add(Approval(agreement_id=s["ag"]["id"], version=2, hash=v2["hash"], role="freelancer",
                        wallet=s["f"].address, signature="1" * 88))
        db.commit()
    put_state(chain, s, make_state(s, agreement_hash=v2["hash"], version=2))
    r = sync(client, s)
    assert r.status_code == 409 and code(r) == "funded_version_unapproved", r.text
    assert_unfunded(client, s)


def test_both_approved_v2_funding_binds_v2(client, chain, funded_setup):
    s = funded_setup
    v2 = propose_v2(client, s).json()["versions"][1]
    approve(client, s, 2, v2["hash"], "client")
    approve(client, s, 2, v2["hash"], "freelancer")
    put_state(chain, s, make_state(s, agreement_hash=v2["hash"], version=2))
    args = dict(s["create_args"], agreement_hash=v2["hash"], version=2)
    r = post_tx(client, s, create_tx(chain, s, args))
    assert r.status_code == 200 and r.json()["funded_version"] == 2, r.text


# ---- 7/9. hash or version not on record ------------------------------------------------------


@pytest.mark.parametrize("variant", ["unknown_hash", "version_differs", "unknown_version"])
def test_escrow_commitment_not_on_record_refused(client, chain, funded_setup, variant):
    s = funded_setup
    h1 = s["ag"]["versions"][0]["hash"]
    hash_, version, expected = {
        "unknown_hash": ("ab" * 32, 1, "agreement_hash_mismatch"),
        "version_differs": (h1, 2, "agreement_version_mismatch"),
        "unknown_version": (h1, 7, "agreement_version_mismatch"),
    }[variant]
    put_state(chain, s, make_state(s, agreement_hash=hash_, version=version))
    for r in (sync(client, s), post_tx(client, s, create_tx(chain, s))):
        assert r.status_code == 409 and code(r) == expected, (variant, r.text)
    assert_unfunded(client, s)


# ---- 8. foreign / malformed escrow account -------------------------------------------------


@pytest.mark.parametrize("variant", ["wrong_client", "wrong_freelancer", "wrong_mint", "wrong_agreement_id",
                                     "wrong_owner", "not_an_escrow"])
def test_foreign_or_malformed_escrow_refused(client, chain, funded_setup, variant):
    from conftest import Wallet

    s = funded_setup
    h1 = s["ag"]["versions"][0]["hash"]
    other = Wallet().address
    if variant == "wrong_owner":
        put_state(chain, s, s["state"], owner=SYSTEM_PROGRAM_ID)
    elif variant == "not_an_escrow":
        chain.accounts[s["escrow"]] = (TEST_PROGRAM_ID, b"\x00" * 40)
    else:
        kw = {
            "wrong_client": {"client": other},
            "wrong_freelancer": {"freelancer": other},
            "wrong_mint": {"mint": other},
            "wrong_agreement_id": {"agreement_id_hex": uuid.uuid4().bytes.hex()},
        }[variant]
        put_state(chain, s, make_state(s, agreement_hash=h1, version=1, **kw))
    expected = {"wrong_owner": "escrow_wrong_owner", "not_an_escrow": "escrow_decode_failed"}.get(variant, "escrow_mismatch")
    for r in (sync(client, s), post_tx(client, s, create_tx(chain, s))):
        assert r.status_code == 400 and code(r) == expected, (variant, r.text)
    assert_unfunded(client, s)


# ---- 10. database tamper of the funded version ----------------------------------------------


@pytest.mark.parametrize("variant", ["document_only", "document_and_hash"])
def test_tampered_stored_version_refused(client, chain, funded_setup, variant):
    s = funded_setup
    put_state(chain, s, s["state"])
    with SessionLocal() as db:
        row = db.query(AgreementVersion).filter(AgreementVersion.agreement_id == s["ag"]["id"]).one()
        row.document = dict(row.document, title="rewritten in the database")
        if variant == "document_and_hash":
            row.hash = "cd" * 32
        db.commit()
    r = sync(client, s)
    assert r.status_code == 409 and code(r) == "agreement_hash_mismatch", (variant, r.text)
    r = post_tx(client, s, create_tx(chain, s))
    # With the hash column rewritten too, the signed approvals no longer match any stored version,
    # so /tx stops even earlier (no doubly-approved version).
    expected = "agreement_hash_mismatch" if variant == "document_only" else "not_ready"
    assert r.status_code == 409 and code(r) == expected, (variant, r.text)
    assert_unfunded(client, s)


# ---- 11. access control -----------------------------------------------------------------------


def test_stranger_cannot_sync_or_recover(client, chain, funded_setup, parties):
    s = funded_setup
    put_state(chain, s, s["state"])
    r = sync(client, s, parties["stranger"][1])
    assert r.status_code == 404
    assert_unfunded(client, s)


# ---- RPC failure during /tx and /sync recovery ------------------------------------------------


def test_chain_down_during_recovery_changes_nothing(client, funded_setup, monkeypatch):
    s = funded_setup
    monkeypatch.setattr(rpc, "_reader", DownChain())
    for r in (sync(client, s), post_tx(client, s, fake_sig())):
        assert r.status_code == 502 and code(r) == "chain_unavailable", r.text
    assert_unfunded(client, s)
    with SessionLocal() as db:
        assert db.query(ChainEvent).count() == 0
        assert db.get(Agreement, s["ag"]["id"]).funded_version is None


# ---- R1-a on approvals -----------------------------------------------------------------------


def test_approval_refused_when_escrow_exists_onchain(client, chain, funded_setup):
    s = funded_setup
    v2 = propose_v2(client, s).json()["versions"][1]
    put_state(chain, s, s["state"])  # v1 funded on-chain meanwhile
    r = client.post(f"/agreements/{s['ag']['id']}/approve",
                    json={"version": 2, "hash": v2["hash"],
                          "signature": s["c"].sign(approval_message(s["ag"]["id"], 2, v2["hash"]))},
                    headers=s["ch"])
    assert r.status_code == 409 and code(r) == "escrow_exists", r.text
    assert get(client, s)["versions"][1]["approvals"] == {"client": False, "freelancer": False}


def test_approval_fails_closed_when_chain_unreadable(client, funded_setup, monkeypatch):
    s = funded_setup
    v2 = propose_v2(client, s).json()["versions"][1]
    monkeypatch.setattr(rpc, "_reader", DownChain())
    r = client.post(f"/agreements/{s['ag']['id']}/approve",
                    json={"version": 2, "hash": v2["hash"],
                          "signature": s["c"].sign(approval_message(s["ag"]["id"], 2, v2["hash"]))},
                    headers=s["ch"])
    assert r.status_code == 503 and code(r) == "chain_unavailable", r.text


# ---- R2-b: structured mismatch errors after funding -----------------------------------------


def _fund(client, chain, s):
    put_state(chain, s, s["state"])
    r = post_tx(client, s, create_tx(chain, s))
    assert r.status_code == 200, r.text


@pytest.mark.parametrize("variant,expected", [
    ("onchain_hash", "agreement_hash_mismatch"),
    ("onchain_version", "agreement_version_mismatch"),
    ("stored_document", "agreement_hash_mismatch"),
])
def test_post_funding_mismatch_is_structured(client, chain, funded_setup, variant, expected):
    s = funded_setup
    _fund(client, chain, s)
    h1 = s["ag"]["versions"][0]["hash"]
    if variant == "onchain_hash":
        put_state(chain, s, make_state(s, agreement_hash="ef" * 32, version=1))
    elif variant == "onchain_version":
        put_state(chain, s, make_state(s, agreement_hash=h1, version=3))
    else:
        with SessionLocal() as db:
            row = db.query(AgreementVersion).filter(AgreementVersion.agreement_id == s["ag"]["id"]).one()
            row.document = dict(row.document, title="rewritten after funding")
            db.commit()
    before = get(client, s)["escrow"]
    r = sync(client, s, s["fh"])
    assert r.status_code == 409 and code(r) == expected, r.text
    assert r.json()["detail"]["message"]
    accepted_sig = fake_sig()
    chain.transactions[accepted_sig] = build_tx(
        accepted_sig, "accept_agreement", {"expected_hash": h1, "expected_version": 1},
        [s["f"].address, s["escrow"]], [s["f"].address])
    r = post_tx(client, s, accepted_sig, s["fh"])
    assert r.status_code == 409 and code(r) == expected, r.text
    assert get(client, s)["escrow"] == before  # the mirror was not overwritten by mismatched data
