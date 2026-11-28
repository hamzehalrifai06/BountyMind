"""End-to-end workflow in SIMULATED mode (no Solana transactions), with a deterministic clock.

Covers the E2E plan: draft -> AI clarification -> finalize -> hash -> fund -> verify & accept ->
submit -> advisory -> approve -> reject/resubmit/dispute -> timeout claim -> reclaim -> cancel,
plus unauthorized access, duplicates and stale hashes/versions.
"""

from __future__ import annotations

import copy

from conftest import Wallet, login
from helpers import ai_reply_for, draft_request

from app.canonical import hash_document
from app.routers.agreements import approval_message


def _draft(client, parties, provider, n=3):
    (c, ch), (f, _) = parties["client"], parties["freelancer"]
    req = draft_request(c.address, f.address, n)
    provider.replies.append(ai_reply_for(req))
    r = client.post("/ai/draft", json=req, headers=ch)
    assert r.status_code == 200, r.text
    return r.json()


def _create(client, parties, provider, n=3):
    body = _draft(client, parties, provider, n)
    r = client.post("/agreements", json={"document": body["document"], "execution_mode": "simulated"},
                    headers=parties["client"][1])
    assert r.status_code == 200, r.text
    return r.json()


def _approve_both(client, parties, ag):
    v = ag["versions"][-1]
    for role in ("client", "freelancer"):
        w, h = parties[role]
        sig = w.sign(approval_message(ag["id"], v["version"], v["hash"]))
        r = client.post(f"/agreements/{ag['id']}/approve",
                        json={"version": v["version"], "hash": v["hash"], "signature": sig}, headers=h)
        assert r.status_code == 200, r.text
    return r.json()


def _sim(client, h, ag_id, action, **kw):
    return client.post(f"/agreements/{ag_id}/simulate", json={"action": action, **kw}, headers=h)


def _funded_active(client, parties, provider, n=3):
    ag = _approve_both(client, parties, _create(client, parties, provider, n))
    assert ag["status"] == "ready_to_fund"
    ch, fh = parties["client"][1], parties["freelancer"][1]
    r = _sim(client, ch, ag["id"], "create_and_fund")
    assert r.status_code == 200, r.text
    r = _sim(client, fh, ag["id"], "accept_agreement")
    assert r.status_code == 200, r.text
    return r.json()


def _submit(client, parties, ag_id, i):
    fh = parties["freelancer"][1]
    r = client.post(f"/agreements/{ag_id}/milestones/{i}/submissions",
                    json={"links": ["https://example.com/demo"], "notes": "Done."}, headers=fh)
    assert r.status_code == 200, r.text
    sub = r.json()
    r = _sim(client, fh, ag_id, "submit_milestone", milestone_index=i, submission_id=sub["submission_id"])
    assert r.status_code == 200, r.text
    return sub, r.json()


def _reject(client, parties, ag_id, i, criterion="m{i}-c1"):
    ch = parties["client"][1]
    r = client.post(f"/agreements/{ag_id}/milestones/{i}/rejections",
                    json={"criterion_id": criterion.format(i=i), "explanation": "Accessibility score was 72 in my test."},
                    headers=ch)
    assert r.status_code == 200, r.text
    rej = r.json()
    return _sim(client, ch, ag_id, "reject_milestone", milestone_index=i, rejection_id=rej["rejection_id"])


def _ms(ag, i):
    return ag["escrow"]["milestones"][i]


# 1-4: drafting, clarification, finalize, hash ------------------------------------------------

def test_draft_returns_document_with_user_terms_and_questions(client, parties, provider):
    body = _draft(client, parties, provider)
    doc = body["document"]
    assert [m["amount"] for m in doc["milestones"]] == ["1000000", "2000000", "3000000"]
    assert doc["total_amount"] == "6000000"
    assert doc["timing_mode"] == "demo" and doc["review_window_secs"] == 120
    assert body["questions"] == ["Who provides the copy text?"]
    assert any(i["field"].startswith("milestones[1]") for i in body["issues"])
    # deterministic layer also runs: criteria ids assigned by the backend, not the AI
    assert doc["milestones"][0]["acceptance_criteria"][0]["id"] == "m0-c0"


def test_finalize_new_version_resets_approvals_and_hash_is_canonical(client, parties, provider):
    ag = _create(client, parties, provider)
    v1 = ag["versions"][0]
    assert v1["hash"] == hash_document(v1["document"])[1]
    assert v1["canonical"].encode() == hash_document(v1["document"])[0]
    _approve_both(client, parties, ag)
    doc2 = copy.deepcopy(v1["document"])
    doc2["version"] = 2
    doc2["exclusions"].append("Copywriting")
    r = client.post(f"/agreements/{ag['id']}/versions", json={"document": doc2}, headers=parties["freelancer"][1])
    assert r.status_code == 200, r.text
    ag2 = r.json()
    assert ag2["status"] == "draft" and ag2["current_version"] == 2
    assert ag2["versions"][1]["hash"] != v1["hash"]
    assert ag2["versions"][0]["hash"] == v1["hash"]  # old version immutable


def test_both_parties_must_approve_same_version_and_hash(client, parties, provider):
    ag = _create(client, parties, provider)
    v = ag["versions"][0]
    c, ch = parties["client"]
    r = client.post(f"/agreements/{ag['id']}/approve",
                    json={"version": 1, "hash": "0" * 64, "signature": c.sign("x")}, headers=ch)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "hash_mismatch"
    # signature over a different message is refused
    r = client.post(f"/agreements/{ag['id']}/approve",
                    json={"version": 1, "hash": v["hash"], "signature": c.sign("something else")}, headers=ch)
    assert r.status_code == 400
    sig = c.sign(approval_message(ag["id"], 1, v["hash"]))
    r = client.post(f"/agreements/{ag['id']}/approve", json={"version": 1, "hash": v["hash"], "signature": sig},
                    headers=ch)
    assert r.json()["status"] == "draft"
    # duplicate approval
    r = client.post(f"/agreements/{ag['id']}/approve", json={"version": 1, "hash": v["hash"], "signature": sig},
                    headers=ch)
    assert r.status_code == 409
    # funding before both approved is refused
    assert _sim(client, ch, ag["id"], "create_and_fund").json()["detail"]["code"] == "not_ready"


# 5-8: fund, accept, submit, advisory, approve -------------------------------------------------

def test_fund_accept_submit_advisory_approve(client, parties, provider, monkeypatch):
    ag = _funded_active(client, parties, provider)
    assert ag["escrow"]["status"] == "Active" and ag["escrow"]["source"] == "simulated"
    assert ag["escrow"]["vault_balance"] == "6000000"
    assert all(t["simulated"] and t["signature"] is None for t in ag["transactions"])

    sub, ag = _submit(client, parties, ag["id"], 0)
    assert _ms(ag, 0)["status"] == "Submitted" and _ms(ag, 0)["submission_hash"] == sub["content_hash"]

    # advisory with mocked evidence collection
    from app.evidence.collect import Evidence
    from app.routers import agreements as routes

    monkeypatch.setattr(routes, "collect_evidence", lambda links: [
        Evidence(url=links[0], kind="web_page", fetched=True, content={"text": "Section 0 renders."})
    ])
    provider.replies.append({"criteria": [
        {"criterion_id": "m0-c0", "verdict": "likely_met", "reasoning": "Page renders.",
         "evidence_urls": ["https://example.com/demo"]},
        {"criterion_id": "m0-c1", "verdict": "not_met", "reasoning": "No score shown.", "evidence_urls": []},
    ]})
    r = client.post(f"/submissions/{sub['submission_id']}/advisory", headers=parties["client"][1])
    assert r.status_code == 200, r.text
    verdicts = {c["criterion_id"]: c["verdict"] for c in r.json()["criteria"]}
    assert verdicts == {"m0-c0": "likely_met", "m0-c1": "unable_to_verify"}  # no evidence -> downgraded

    r = _sim(client, parties["client"][1], ag["id"], "approve_milestone", milestone_index=0)
    assert r.status_code == 200, r.text
    ag = r.json()
    assert _ms(ag, 0)["status"] == "Paid" and ag["escrow"]["vault_balance"] == "5000000"
    # 17: duplicate approval / approve then claim rejected
    assert _sim(client, parties["client"][1], ag["id"], "approve_milestone", milestone_index=0).json()["detail"][
        "code"] == "InvalidMilestoneState"
    assert _sim(client, parties["freelancer"][1], ag["id"], "claim_after_timeout", milestone_index=0).json()[
        "detail"]["code"] == "InvalidMilestoneState"


# 9-12: reject, resubmit, dispute, frozen ------------------------------------------------------

def test_reject_resubmit_dispute_frozen(client, parties, provider, clock):
    ag = _funded_active(client, parties, provider)
    _submit(client, parties, ag["id"], 1)
    clock.advance(30)
    r = _reject(client, parties, ag["id"], 1)
    assert r.status_code == 200, r.text
    ag = r.json()
    m = _ms(ag, 1)
    assert m["status"] == "Pending" and m["rejection_count"] == 1 and m["rejected_criterion"] == 1
    assert m["deadline"] >= clock.t + 120
    # criterion must belong to the milestone
    _submit(client, parties, ag["id"], 1)
    r = client.post(f"/agreements/{ag['id']}/milestones/1/rejections",
                    json={"criterion_id": "m0-c0", "explanation": "wrong milestone criterion"},
                    headers=parties["client"][1])
    assert r.status_code == 400
    r = _reject(client, parties, ag["id"], 1, criterion="m{i}-c0")
    ag = r.json()
    assert _ms(ag, 1)["status"] == "Disputed"
    # frozen: no claim, reclaim, approve, resubmit — even after all windows
    clock.advance(10_000)
    ch, fh = parties["client"][1], parties["freelancer"][1]
    for h, action in ((fh, "claim_after_timeout"), (ch, "reclaim_expired"), (ch, "approve_milestone")):
        r = _sim(client, h, ag["id"], action, milestone_index=1)
        assert r.status_code == 409 and r.json()["detail"]["code"] == "InvalidMilestoneState"
    r = client.post(f"/agreements/{ag['id']}/milestones/1/submissions",
                    json={"links": ["https://example.com/x"]}, headers=fh)
    assert r.status_code == 409


# 13-14: timeout claim and reclaim -------------------------------------------------------------

def test_timeout_claim_and_reclaim_boundaries(client, parties, provider, clock):
    ag = _funded_active(client, parties, provider)
    ch, fh = parties["client"][1], parties["freelancer"][1]
    _submit(client, parties, ag["id"], 0)
    submitted_at = clock.t
    clock.t = submitted_at + 120  # exactly at review_end: still open
    assert _sim(client, fh, ag["id"], "claim_after_timeout", milestone_index=0).json()["detail"][
        "code"] == "ReviewWindowOpen"
    clock.t = submitted_at + 121
    r = _sim(client, fh, ag["id"], "claim_after_timeout", milestone_index=0)
    assert r.status_code == 200 and _ms(r.json(), 0)["status"] == "Paid"
    # rejection after the window is refused
    _submit(client, parties, ag["id"], 2)
    clock.advance(121)
    assert _reject(client, parties, ag["id"], 2).json()["detail"]["code"] == "ReviewWindowClosed"

    # milestone 1 never submitted: reclaim only after deadline + grace
    deadline = _ms(r.json(), 1)["deadline"]
    clock.t = deadline + 120
    assert _sim(client, ch, ag["id"], "reclaim_expired", milestone_index=1).json()["detail"][
        "code"] == "ReclaimTooEarly"
    clock.t = deadline + 121
    r = _sim(client, ch, ag["id"], "reclaim_expired", milestone_index=1)
    assert r.status_code == 200 and _ms(r.json(), 1)["status"] == "Refunded"
    assert _sim(client, ch, ag["id"], "reclaim_expired", milestone_index=1).json()["detail"][
        "code"] == "InvalidMilestoneState"  # no double reclaim
    # milestone 2 still Submitted -> cannot be reclaimed; freelancer claims -> Completed
    assert _sim(client, ch, ag["id"], "reclaim_expired", milestone_index=2).json()["detail"][
        "code"] == "InvalidMilestoneState"
    r = _sim(client, fh, ag["id"], "claim_after_timeout", milestone_index=2)
    ag = r.json()
    assert ag["escrow"]["status"] == "Completed" and ag["escrow"]["vault_balance"] == "0"


def test_late_submission_allowed_until_reclaimed(client, parties, provider, clock):
    ag = _funded_active(client, parties, provider, n=1)
    clock.t = _ms(ag, 0)["deadline"] + 500
    _, ag = _submit(client, parties, ag["id"], 0)
    assert _ms(ag, 0)["status"] == "Submitted"
    r = _sim(client, parties["client"][1], ag["id"], "reclaim_expired", milestone_index=0)
    assert r.json()["detail"]["code"] == "InvalidMilestoneState"


# 15: cancel before acceptance ----------------------------------------------------------------

def test_cancel_before_accept_and_not_after(client, parties, provider):
    ag = _approve_both(client, parties, _create(client, parties, provider))
    ch, fh = parties["client"][1], parties["freelancer"][1]
    _sim(client, ch, ag["id"], "create_and_fund")
    assert _sim(client, fh, ag["id"], "cancel_before_accept").json()["detail"]["code"] == "Unauthorized"
    r = _sim(client, ch, ag["id"], "cancel_before_accept")
    ag = r.json()
    assert ag["escrow"]["status"] == "Cancelled" and ag["escrow"]["vault_balance"] == "0"
    assert _sim(client, fh, ag["id"], "accept_agreement").json()["detail"]["code"] == "InvalidEscrowStatus"

    ag2 = _funded_active(client, parties, provider)
    assert _sim(client, ch, ag2["id"], "cancel_before_accept").json()["detail"]["code"] == "InvalidEscrowStatus"


# 16-18: authorization, duplicates, stale hash/version -----------------------------------------

def test_unauthorized_users_cannot_act(client, parties, provider):
    ag = _funded_active(client, parties, provider)
    ch, fh, sh = parties["client"][1], parties["freelancer"][1], parties["stranger"][1]
    assert client.get(f"/agreements/{ag['id']}", headers=sh).status_code == 404
    assert client.get(f"/agreements/{ag['id']}").status_code == 401
    assert ag["id"] not in [a["id"] for a in client.get("/agreements", headers=sh).json()]
    assert _sim(client, sh, ag["id"], "approve_milestone", milestone_index=0).status_code == 404
    # wrong role inside the agreement
    r = client.post(f"/agreements/{ag['id']}/milestones/0/submissions", json={"links": ["https://a.example"]},
                    headers=ch)
    assert r.status_code == 403
    _submit(client, parties, ag["id"], 0)
    assert _sim(client, fh, ag["id"], "approve_milestone", milestone_index=0).json()["detail"][
        "code"] == "Unauthorized"
    r = client.post(f"/agreements/{ag['id']}/milestones/0/rejections",
                    json={"criterion_id": "m0-c0", "explanation": "freelancer cannot reject"}, headers=fh)
    assert r.status_code == 403
    # simulated agreements never accept real transaction submissions
    r = client.post(f"/agreements/{ag['id']}/tx", json={"signature": "1" * 88}, headers=ch)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "simulated_agreement"


def test_stale_hash_and_version_rejected_on_accept(client, parties, provider):
    ag = _approve_both(client, parties, _create(client, parties, provider))
    ch, fh = parties["client"][1], parties["freelancer"][1]
    _sim(client, ch, ag["id"], "create_and_fund")
    r = _sim(client, fh, ag["id"], "accept_agreement", expected_hash="a" * 64)
    assert r.json()["detail"]["code"] == "HashMismatch"
    r = _sim(client, fh, ag["id"], "accept_agreement", expected_version=2)
    assert r.json()["detail"]["code"] == "VersionMismatch"
    assert _sim(client, ch, ag["id"], "create_and_fund").json()["detail"]["code"] == "already_funded"
    # amendments after funding are not supported
    doc = copy.deepcopy(ag["versions"][0]["document"])
    doc["version"] = 2
    r = client.post(f"/agreements/{ag['id']}/versions", json={"document": doc}, headers=ch)
    assert r.status_code == 409


def test_party_cannot_create_agreement_for_someone_else(client, parties, provider):
    body = _draft(client, parties, provider)
    r = client.post("/agreements", json={"document": body["document"], "execution_mode": "simulated"},
                    headers=parties["freelancer"][1])
    assert r.status_code == 403
    other = Wallet()
    h = login(client, other)
    r = client.post("/ai/draft", json=draft_request(parties["client"][0].address, other.address), headers=h)
    assert r.status_code == 403
