"""Devnet transaction verification against a FAKE chain reader.

The fake returns transactions and accounts in the exact RPC "json" encoding with real
instruction bytes (app/solana/layout.py), so the strict verifier is exercised end to end.
This does NOT prove anything about the deployed program; it proves the backend refuses
anything that does not match.
"""

from __future__ import annotations

import hashlib
import uuid

import base58
import pytest
from conftest import TEST_MINT, TEST_PROGRAM_ID
from helpers import ai_reply_for, draft_request

from app import escrow_rules
from app.routers.agreements import approval_message
from app.solana.layout import decode_escrow, encode_escrow, encode_instruction
from app.solana.pda import (
    ASSOCIATED_TOKEN_PROGRAM_ID,
    SYSTEM_PROGRAM_ID,
    TOKEN_PROGRAM_ID,
    associated_token_address,
    escrow_pda,
)

_counter = [0]


def fake_sig() -> str:
    _counter[0] += 1
    return base58.b58encode(hashlib.sha512(f"sig-{_counter[0]}".encode()).digest()).decode()


def build_tx(sig, ix_name, args, accounts: list[str], signers: list[str], program_id=TEST_PROGRAM_ID, err=None,
             block_time=1_800_000_100):
    keys: list[str] = []
    for k in signers + [a for a in accounts if a not in signers] + [program_id]:
        if k not in keys:
            keys.append(k)
    return {
        "blockTime": block_time,
        "meta": {"err": err, "loadedAddresses": {"writable": [], "readonly": []}},
        "transaction": {
            "signatures": [sig],
            "message": {
                "header": {"numRequiredSignatures": len(signers)},
                "accountKeys": keys,
                "instructions": [{
                    "programIdIndex": keys.index(program_id),
                    "accounts": [keys.index(a) for a in accounts],
                    "data": base58.b58encode(encode_instruction(ix_name, args)).decode(),
                }],
            },
        },
    }


@pytest.fixture()
def funded_setup(client, parties, provider, chain):
    (c, ch), (f, fh) = parties["client"], parties["freelancer"]
    req = draft_request(c.address, f.address, 2)
    provider.replies.append(ai_reply_for(req))
    doc = client.post("/ai/draft", json=req, headers=ch).json()["document"]
    ag = client.post("/agreements", json={"document": doc, "execution_mode": "devnet"}, headers=ch).json()
    v = ag["versions"][0]
    for w, h in ((c, ch), (f, fh)):
        client.post(f"/agreements/{ag['id']}/approve",
                    json={"version": 1, "hash": v["hash"], "signature": w.sign(approval_message(ag["id"], 1, v["hash"]))},
                    headers=h)
    escrow, _ = escrow_pda(TEST_PROGRAM_ID, c.address, uuid.UUID(ag["id"]).bytes)
    vault = associated_token_address(escrow, TEST_MINT)
    create_args = {
        "agreement_id": uuid.UUID(ag["id"]).bytes.hex(), "agreement_hash": v["hash"], "version": 1,
        "freelancer": f.address, "total_amount": int(doc["total_amount"]),
        "review_window_secs": 120, "grace_period_secs": 120, "revision_extension_secs": 120,
        "milestones": [{"amount": int(m["amount"]), "deadline": m["deadline"], "criteria_count": 2}
                       for m in doc["milestones"]],
    }
    create_accounts = [c.address, TEST_MINT, escrow, vault, associated_token_address(c.address, TEST_MINT),
                       TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID]
    state = escrow_rules.create_and_fund(
        actor=c.address, client=c.address, freelancer=f.address, mint=TEST_MINT,
        agreement_id_hex=create_args["agreement_id"], agreement_hash=v["hash"], version=1,
        total_amount=create_args["total_amount"], review_window_secs=120, grace_period_secs=120,
        revision_extension_secs=120, milestones=create_args["milestones"], now=1_800_000_000,
    )
    return {
        "ag": ag, "doc": doc, "c": c, "f": f, "ch": ch, "fh": fh, "escrow": escrow, "vault": vault,
        "create_args": create_args, "create_accounts": create_accounts, "state": state,
    }


def put_state(chain, s, state, owner=TEST_PROGRAM_ID):
    chain.accounts[s["escrow"]] = (owner, encode_escrow(state))
    chain.balances[s["vault"]] = state.unsettled_total()


def post_tx(client, s, sig, headers=None):
    return client.post(f"/agreements/{s['ag']['id']}/tx", json={"signature": sig}, headers=headers or s["ch"])


def test_valid_create_and_accept_are_mirrored(client, chain, funded_setup):
    s = funded_setup
    sig = fake_sig()
    chain.transactions[sig] = build_tx(sig, "create_and_fund", s["create_args"], s["create_accounts"], [s["c"].address])
    put_state(chain, s, s["state"])
    r = post_tx(client, s, sig)
    assert r.status_code == 200, r.text
    ag = r.json()
    assert ag["status"] == "funded" and ag["escrow"]["source"] == "devnet"
    assert ag["escrow"]["vault_balance"] == ag["escrow"]["total_amount"]
    assert ag["transactions"][0]["signature"] == sig and not ag["transactions"][0]["simulated"]
    assert ag["chain"]["escrow_pda"] == s["escrow"]

    # duplicate submission of the same signature (test 17)
    assert post_tx(client, s, sig).status_code == 409

    # accept by the freelancer
    accepted, _ = escrow_rules.apply(s["state"], "accept_agreement", s["f"].address, 1_800_000_050,
                                     expected_hash=s["state"].agreement_hash, expected_version=1)
    sig2 = fake_sig()
    chain.transactions[sig2] = build_tx(sig2, "accept_agreement",
                                        {"expected_hash": s["state"].agreement_hash, "expected_version": 1},
                                        [s["f"].address, s["escrow"]], [s["f"].address])
    put_state(chain, s, accepted)
    r = post_tx(client, s, sig2, s["fh"])
    assert r.status_code == 200 and r.json()["escrow"]["status"] == "Active"


@pytest.mark.parametrize("case", [
    "not_found", "failed", "wrong_program", "wrong_signer", "unsigned", "wrong_escrow", "wrong_mint",
    "wrong_amount", "wrong_hash", "wrong_vault", "wrong_token_program", "escrow_not_owned",
])
def test_forged_or_mismatched_create_is_rejected(client, chain, funded_setup, case):
    s = funded_setup
    sig = fake_sig()
    args = dict(s["create_args"])
    accounts = list(s["create_accounts"])
    signers = [s["c"].address]
    program = TEST_PROGRAM_ID
    err = None
    owner = TEST_PROGRAM_ID
    if case == "failed":
        err = {"InstructionError": [0, {"Custom": 6011}]}
    elif case == "wrong_program":
        program = base58.b58encode(hashlib.sha256(b"other-program").digest()).decode()
    elif case == "wrong_signer":
        accounts[0] = s["f"].address
        signers = [s["f"].address]
    elif case == "unsigned":
        signers = [s["f"].address]  # client listed but not among required signers
    elif case == "wrong_escrow":
        accounts[2] = s["vault"]
    elif case == "wrong_mint":
        accounts[1] = base58.b58encode(hashlib.sha256(b"fake-mint").digest()).decode()
    elif case == "wrong_amount":
        args["milestones"] = [dict(args["milestones"][0], amount=args["milestones"][0]["amount"] + 1),
                              args["milestones"][1]]
    elif case == "wrong_hash":
        args["agreement_hash"] = "ab" * 32
    elif case == "wrong_vault":
        accounts[3] = associated_token_address(s["c"].address, TEST_MINT)
    elif case == "wrong_token_program":
        accounts[5] = SYSTEM_PROGRAM_ID
    elif case == "escrow_not_owned":
        owner = SYSTEM_PROGRAM_ID
    if case != "not_found":
        chain.transactions[sig] = build_tx(sig, "create_and_fund", args, accounts, signers, program_id=program, err=err)
    put_state(chain, s, s["state"], owner=owner)
    r = post_tx(client, s, sig)
    assert r.status_code in (400, 409), (case, r.text)
    expected = {
        "not_found": "tx_not_confirmed", "failed": "tx_failed", "wrong_program": "unexpected_instructions",
        "wrong_signer": "wrong_signer", "unsigned": "signer_missing", "wrong_escrow": "account_mismatch",
        "wrong_mint": "account_mismatch", "wrong_amount": "argument_mismatch", "wrong_hash": "argument_mismatch",
        "wrong_vault": "account_mismatch", "wrong_token_program": "account_mismatch",
        "escrow_not_owned": "escrow_wrong_owner",
    }[case]
    assert r.json()["detail"]["code"] == expected, (case, r.text)
    ag = client.get(f"/agreements/{s['ag']['id']}", headers=s["ch"]).json()
    assert ag["status"] == "ready_to_fund" and ag["escrow"] is None  # nothing was recorded


def test_invalid_signature_format_rejected(client, chain, funded_setup):
    r = post_tx(client, funded_setup, "x" * 40)
    assert r.status_code == 400 and r.json()["detail"]["code"] == "invalid_signature"


def test_state_mismatch_and_chain_overrides_database(client, chain, funded_setup):
    s = funded_setup
    sig = fake_sig()
    chain.transactions[sig] = build_tx(sig, "create_and_fund", s["create_args"], s["create_accounts"], [s["c"].address])
    put_state(chain, s, s["state"])
    assert post_tx(client, s, sig).status_code == 200

    # A forged "approve" whose effect is not visible on-chain is refused.
    sig2 = fake_sig()
    pay_accounts = [s["c"].address, s["escrow"], TEST_MINT, s["vault"],
                    associated_token_address(s["f"].address, TEST_MINT), TOKEN_PROGRAM_ID]
    chain.transactions[sig2] = build_tx(sig2, "approve_milestone", {"index": 0}, pay_accounts, [s["c"].address])
    r = post_tx(client, s, sig2)
    assert r.status_code == 400 and r.json()["detail"]["code"] == "state_mismatch"

    # Sync always reflects the chain, whatever the mirror says.
    from app.db import Agreement, SessionLocal

    with SessionLocal() as db:
        a = db.get(Agreement, s["ag"]["id"])
        st = dict(a.escrow_state)
        st["status"] = "Completed"  # tamper with the off-chain mirror
        a.escrow_state = st
        db.commit()
    r = client.post(f"/agreements/{s['ag']['id']}/sync", headers=s["fh"])
    assert r.status_code == 200 and r.json()["escrow"]["status"] == "AwaitingAcceptance"


def test_submit_requires_known_submission_hash(client, chain, funded_setup):
    s = funded_setup
    sig = fake_sig()
    chain.transactions[sig] = build_tx(sig, "create_and_fund", s["create_args"], s["create_accounts"], [s["c"].address])
    put_state(chain, s, s["state"])
    post_tx(client, s, sig)
    sig2 = fake_sig()
    chain.transactions[sig2] = build_tx(sig2, "submit_milestone", {"index": 0, "submission_hash": "cd" * 32},
                                        [s["f"].address, s["escrow"]], [s["f"].address])
    r = post_tx(client, s, sig2, s["fh"])
    assert r.status_code == 400 and r.json()["detail"]["code"] == "unknown_submission"


# ---- Milestone approval after an unrecorded submit (regression) ---------------------------------
# Incident: the freelancer's submit_milestone confirmed on-chain while POST /tx failed (backend
# misconfigured, 503). The stored mirror kept the milestone "Pending", so the client never got an
# Approve action. POST /sync must recover the state, and the client's approval must then verify.


def _activate(client, chain, s):
    """create_and_fund + accept_agreement, both confirmed on-chain AND recorded via /tx."""
    sig = fake_sig()
    chain.transactions[sig] = build_tx(sig, "create_and_fund", s["create_args"], s["create_accounts"], [s["c"].address])
    put_state(chain, s, s["state"])
    assert post_tx(client, s, sig).status_code == 200
    accepted, _ = escrow_rules.apply(s["state"], "accept_agreement", s["f"].address, 1_800_000_050,
                                     expected_hash=s["state"].agreement_hash, expected_version=1)
    sig = fake_sig()
    chain.transactions[sig] = build_tx(sig, "accept_agreement",
                                       {"expected_hash": s["state"].agreement_hash, "expected_version": 1},
                                       [s["f"].address, s["escrow"]], [s["f"].address])
    put_state(chain, s, accepted)
    assert post_tx(client, s, sig, s["fh"]).status_code == 200
    return accepted


def _submitted_but_unrecorded(client, chain, s):
    """Freelancer submits off-chain + on-chain, but the /tx call never happens (as in the incident)."""
    accepted = _activate(client, chain, s)
    r = client.post(f"/agreements/{s['ag']['id']}/milestones/0/submissions",
                    json={"links": ["https://example.com/demo"], "notes": "Done."}, headers=s["fh"])
    assert r.status_code == 200, r.text
    sub = r.json()
    submitted, _ = escrow_rules.apply(accepted, "submit_milestone", s["f"].address, 1_800_000_060,
                                      index=0, submission_hash=sub["content_hash"])
    put_state(chain, s, submitted)
    return submitted, sub


def _pay_accounts(s, signer=None, recipient=None):
    return [signer or s["c"].address, s["escrow"], TEST_MINT, s["vault"],
            recipient or associated_token_address(s["f"].address, TEST_MINT), TOKEN_PROGRAM_ID]


def _get(client, s):
    return client.get(f"/agreements/{s['ag']['id']}", headers=s["ch"]).json()


def test_unrecorded_submit_recovered_by_sync_then_client_approval_recorded(client, chain, funded_setup):
    s = funded_setup
    submitted, sub = _submitted_but_unrecorded(client, chain, s)

    # The stale mirror: the client would see no Approve action.
    before = _get(client, s)
    assert before["escrow"]["milestones"][0]["status"] == "Pending"
    assert not before["submissions"][0]["onchain"]

    # Re-read chain: the mirror catches up, and the submission is flagged from the chain's own hash.
    r = client.post(f"/agreements/{s['ag']['id']}/sync", headers=s["ch"])
    assert r.status_code == 200, r.text
    synced = r.json()
    assert synced["escrow"]["milestones"][0]["status"] == "Submitted"
    assert synced["escrow"]["milestones"][0]["submission_hash"] == sub["content_hash"]
    assert [x["onchain"] for x in synced["submissions"]] == [True]
    assert not [t for t in synced["transactions"] if t["instruction"] == "submit_milestone"]  # no fake record

    # The client approves milestone 0: exactly its amount leaves the vault, to the freelancer's ATA.
    amount = submitted.milestones[0].amount
    paid, payout = escrow_rules.apply(submitted, "approve_milestone", s["c"].address, 1_800_000_070, index=0)
    assert payout == amount
    sig = fake_sig()
    chain.transactions[sig] = build_tx(sig, "approve_milestone", {"index": 0}, _pay_accounts(s), [s["c"].address])
    put_state(chain, s, paid)
    r = post_tx(client, s, sig)
    assert r.status_code == 200, r.text
    ag = r.json()
    assert ag["escrow"]["milestones"][0]["status"] == "Paid"
    assert ag["escrow"]["milestones"][1]["status"] == "Pending"
    assert int(ag["escrow"]["vault_balance"]) == int(s["doc"]["total_amount"]) - amount
    tx = [t for t in ag["transactions"] if t["instruction"] == "approve_milestone"]
    assert len(tx) == 1 and tx[0]["signature"] == sig and tx[0]["milestone_index"] == 0 and not tx[0]["simulated"]

    # No double payment: the same signature cannot be recorded twice ...
    assert post_tx(client, s, sig).status_code == 409
    # ... and a second approval attempt fails on-chain (InvalidMilestoneState) and is never recorded.
    sig2 = fake_sig()
    chain.transactions[sig2] = build_tx(sig2, "approve_milestone", {"index": 0}, _pay_accounts(s), [s["c"].address],
                                        err={"InstructionError": [0, {"Custom": 6016}]})
    r = post_tx(client, s, sig2)
    assert r.status_code == 400 and r.json()["detail"]["code"] == "tx_failed"
    assert len([t for t in _get(client, s)["transactions"] if t["instruction"] == "approve_milestone"]) == 1


@pytest.mark.parametrize("case", ["freelancer_signs", "wrong_recipient", "failed_on_chain", "pending_milestone"])
def test_invalid_milestone_approval_is_never_recorded(client, chain, funded_setup, case):
    s = funded_setup
    submitted, _ = _submitted_but_unrecorded(client, chain, s)
    assert client.post(f"/agreements/{s['ag']['id']}/sync", headers=s["ch"]).status_code == 200
    index, signer, recipient, err, headers = 0, s["c"].address, None, None, s["ch"]
    if case == "freelancer_signs":  # the freelancer cannot approve their own milestone
        signer, headers = s["f"].address, s["fh"]
    elif case == "wrong_recipient":  # payment must go to the freelancer's token account
        recipient = associated_token_address(s["c"].address, TEST_MINT)
    elif case == "failed_on_chain":
        err = {"InstructionError": [0, {"Custom": 6000}]}
    elif case == "pending_milestone":  # milestone 1 was never submitted; chain state stays unchanged
        index = 1
    sig = fake_sig()
    chain.transactions[sig] = build_tx(sig, "approve_milestone", {"index": index},
                                       _pay_accounts(s, signer, recipient), [signer], err=err)
    r = post_tx(client, s, sig, headers)
    expected = {"freelancer_signs": "wrong_signer", "wrong_recipient": "account_mismatch",
                "failed_on_chain": "tx_failed", "pending_milestone": "state_mismatch"}[case]
    assert r.status_code == 400 and r.json()["detail"]["code"] == expected, (case, r.text)
    ag = _get(client, s)
    assert [m["status"] for m in ag["escrow"]["milestones"]] == ["Submitted", "Pending"]
    assert not [t for t in ag["transactions"] if t["instruction"] == "approve_milestone"]


def test_sync_flags_only_submissions_whose_hash_is_on_chain(client, chain, funded_setup):
    s = funded_setup
    _activate(client, chain, s)
    subs = []
    for note in ("first", "second"):  # two off-chain submissions; only the second reaches the chain
        r = client.post(f"/agreements/{s['ag']['id']}/milestones/0/submissions",
                        json={"links": ["https://example.com/demo"], "notes": note}, headers=s["fh"])
        subs.append(r.json())
    state = decode_escrow(chain.accounts[s["escrow"]][1])
    submitted, _ = escrow_rules.apply(state, "submit_milestone", s["f"].address, 1_800_000_060,
                                      index=0, submission_hash=subs[1]["content_hash"])
    put_state(chain, s, submitted)
    ag = client.post(f"/agreements/{s['ag']['id']}/sync", headers=s["fh"]).json()
    flags = {x["id"]: x["onchain"] for x in ag["submissions"]}
    assert flags == {subs[0]["submission_id"]: False, subs[1]["submission_id"]: True}


def test_tx_before_approval_refused(client, chain, parties, provider):
    (c, ch), (f, _) = parties["client"], parties["freelancer"]
    req = draft_request(c.address, f.address, 1)
    provider.replies.append(ai_reply_for(req))
    doc = client.post("/ai/draft", json=req, headers=ch).json()["document"]
    ag = client.post("/agreements", json={"document": doc, "execution_mode": "devnet"}, headers=ch).json()
    r = client.post(f"/agreements/{ag['id']}/tx", json={"signature": fake_sig()}, headers=ch)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "not_ready"
    r = client.post(f"/agreements/{ag['id']}/simulate", json={"action": "create_and_fund"}, headers=ch)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "devnet_agreement"
