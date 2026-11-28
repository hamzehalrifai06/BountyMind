"""Restore-after-database-loss (app/recovery.py). Isolated temp DB + fake chain only (conftest).

Scenario: a funded Devnet agreement with a confirmed submission exists on-chain; the database is
lost (tables dropped in the TEMP test database); the recovered records + two recovery-time
approval signatures must rebuild it, and every tampering attempt must be refused.
"""

from __future__ import annotations

import json

import pytest
from conftest import TEST_MINT  # noqa: F401  (ensures the test env is configured first)
from test_devnet_verify import (  # noqa: F401  (fixture import)
    _submitted_but_unrecorded,
    build_tx,
    fake_sig,
    funded_setup,
    put_state,
)

from app.db import Agreement, Approval, Base, RecoveryRecord, SessionLocal, engine
from app.recovery import RestoreError, restore_agreement
from app.routers.agreements import approval_message

NOW = 1_800_000_500


@pytest.fixture()
def lost(client, chain, funded_setup):
    """Build the on-chain history, capture what forensic recovery would return, then lose the DB."""
    s = funded_setup
    submitted, sub = _submitted_but_unrecorded(client, chain, s)
    sig_submit = fake_sig()
    chain.transactions[sig_submit] = build_tx(
        sig_submit, "submit_milestone", {"index": 0, "submission_hash": sub["content_hash"]},
        [s["f"].address, s["escrow"]], [s["f"].address])
    tx_sigs = [t["signature"] for t in client.get(f"/agreements/{s['ag']['id']}", headers=s["ch"]).json()["transactions"]]
    tx_sigs.append(sig_submit)

    ag = client.get(f"/agreements/{s['ag']['id']}", headers=s["ch"]).json()
    v = ag["versions"][0]
    srow = ag["submissions"][0]
    records = {
        "source": "test",
        "agreements": {ag["id"]: {"document": v["document"],
                                  "version_fragment": {"created_by": v["created_by"], "created_at": v["created_at"]}}},
        "submissions": [{"id": srow["id"], "agreement_id": ag["id"], "milestone_index": 0,
                         "links": json.dumps(srow["links"]), "notes": srow["notes"],
                         "content_hash": srow["content_hash"], "created_at": srow["created_at"]}],
        "advisories": [{"submission_id": srow["id"], "agreement_id": ag["id"], "created_at": srow["created_at"] + 5,
                        "report_valid_json": True, "report": {"submission_id": srow["id"], "criteria": []}}],
    }
    # The loss happens in the isolated temporary test database only.
    Base.metadata.drop_all(engine)
    Base.metadata.create_all(engine)
    msg = approval_message(ag["id"], 1, v["hash"])
    return {**s, "records": records, "tx_sigs": tx_sigs, "hash": v["hash"], "version_created_at": v["created_at"],
            "client_sig": s["c"].sign(msg), "freelancer_sig": s["f"].sign(msg), "id": ag["id"],
            "sub_id": srow["id"], "submitted": submitted}


def _restore(L, **over):
    args = dict(records=L["records"], agreement_id=L["id"], client_signature=L["client_sig"],
                freelancer_signature=L["freelancer_sig"], tx_signatures=L["tx_sigs"], now=NOW)
    args.update(over)
    with SessionLocal() as db:
        return restore_agreement(db, **args)


def test_restore_rebuilds_the_agreement_with_honest_provenance(lost):
    r = _restore(lost)
    assert r["status"] == "funded" and r["funded_version"] == 1
    assert r["versions"][0]["hash"] == lost["hash"]
    assert r["versions"][0]["created_at"] == lost["version_created_at"]  # recovered, not invented
    assert r["versions"][0]["approvals"] == {"client": True, "freelancer": True}
    assert [m["status"] for m in r["escrow"]["milestones"]] == ["Submitted", "Pending"]
    assert int(r["escrow"]["vault_balance"]) == int(r["versions"][0]["document"]["total_amount"])
    # Chain events come only from verified real signatures, in order, plus the sync record.
    assert [(t["instruction"], t["signature"]) for t in r["transactions"][:3]] == list(
        zip(["create_and_fund", "accept_agreement", "submit_milestone"], lost["tx_sigs"]))
    assert [s["onchain"] for s in r["submissions"]] == [True]
    assert len(r["advisories"]) == 1
    kinds = [x["kind"] for x in r["recovery"]]
    assert kinds == ["agreement_restored", "approval_reconfirmation", "approval_reconfirmation"]
    assert all("Not a historical record" in x["detail"]["note"] for x in r["recovery"][1:])
    with SessionLocal() as db:
        # Approvals are dated at recovery time, never backdated.
        assert {a.created_at for a in db.query(Approval)} == {NOW}
        assert db.query(RecoveryRecord).count() == 3


@pytest.mark.parametrize("case", [
    "client_sig_by_freelancer", "swapped_signatures", "garbage_signature", "tampered_title", "tampered_amount",
    "tampered_deadline", "tampered_submission", "wrong_version_creator", "failed_transaction", "unknown_transaction",
])
def test_restore_refuses_anything_that_does_not_verify(lost, chain, case):
    over = {}
    records = json.loads(json.dumps(lost["records"]))
    doc = records["agreements"][lost["id"]]["document"]
    if case == "client_sig_by_freelancer":
        over["client_signature"] = lost["freelancer_sig"]
    elif case == "swapped_signatures":
        over.update(client_signature=lost["freelancer_sig"], freelancer_signature=lost["client_sig"])
    elif case == "garbage_signature":
        over["freelancer_signature"] = "1" * 88
    elif case == "tampered_title":
        doc["title"] += " (edited)"
    elif case == "tampered_amount":
        doc["milestones"][0]["amount"] = str(int(doc["milestones"][0]["amount"]) + 1)
        doc["milestones"][1]["amount"] = str(int(doc["milestones"][1]["amount"]) - 1)
    elif case == "tampered_deadline":
        doc["milestones"][0]["deadline"] += 60
    elif case == "tampered_submission":
        records["submissions"][0]["notes"] += "!"
    elif case == "wrong_version_creator":
        records["agreements"][lost["id"]]["version_fragment"]["created_by"] = lost["f"].address
    elif case == "failed_transaction":
        sig = lost["tx_sigs"][1]
        chain.transactions[sig]["meta"]["err"] = {"InstructionError": [0, {"Custom": 6000}]}
    elif case == "unknown_transaction":
        over["tx_signatures"] = lost["tx_sigs"] + [fake_sig()]
    reason = {
        "client_sig_by_freelancer": "client signature is not valid", "swapped_signatures": "client signature is not valid",
        "garbage_signature": "freelancer signature is not valid", "tampered_title": "!= on-chain agreement_hash",
        "tampered_amount": "!= on-chain agreement_hash", "tampered_deadline": "!= on-chain agreement_hash",
        "tampered_submission": "does not reproduce its content hash",
        "wrong_version_creator": "creator is not the client", "failed_transaction": "tx_failed",
        "unknown_transaction": "tx_not_confirmed",
    }[case]
    with pytest.raises(RestoreError, match=reason.replace("!", "\\!")):
        _restore(lost, records=records, **over)


def test_restore_refuses_an_existing_agreement(lost):
    _restore(lost)
    with pytest.raises(RestoreError, match="already exists"):
        _restore(lost)


def test_normal_approval_rules_are_unchanged_after_restore(client, lost):
    """The escrow freeze still applies: no new approvals once funded (restore adds no bypass)."""
    _restore(lost)
    from conftest import login

    ch = login(client, lost["c"])
    r = client.post(f"/agreements/{lost['id']}/approve",
                    json={"version": 1, "hash": lost["hash"], "signature": lost["client_sig"]}, headers=ch)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "already_funded"
    with SessionLocal() as db:
        assert db.get(Agreement, lost["id"]).status == "funded"
