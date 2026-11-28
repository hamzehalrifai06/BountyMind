"""Local no-wallet demo: off by default, never in production, simulated-only, no Solana access."""

from __future__ import annotations

import pytest
from conftest import T0, Wallet, login

from app.auth import demo_identity

BRIEF = "We need a small marketing site for a bakery. It must have a menu page. It needs a contact form."


def demo_login(client, role):
    r = client.post("/auth/demo", json={"role": role})
    assert r.status_code == 200, r.text
    return {"Authorization": f"Bearer {r.json()['access_token']}"}, r.json()["wallet"]


@pytest.fixture()
def demo_on(monkeypatch):
    monkeypatch.setenv("LOCAL_DEMO", "true")
    monkeypatch.setenv("AI_PROVIDER", "offline-demo")


def test_demo_login_is_off_by_default(client):
    assert client.post("/auth/demo", json={"role": "client"}).status_code == 404
    h = client.get("/health").json()
    assert h["local_demo"] is False and h["demo_identities"] is None


def test_demo_login_disabled_in_production(client, monkeypatch):
    monkeypatch.setenv("LOCAL_DEMO", "true")
    monkeypatch.setenv("APP_ENV", "production")
    assert client.post("/auth/demo", json={"role": "client"}).status_code == 404


def test_demo_token_dies_when_demo_is_switched_off(client, monkeypatch, demo_on):
    h, _ = demo_login(client, "client")
    assert client.get("/agreements", headers=h).status_code == 200
    monkeypatch.setenv("LOCAL_DEMO", "false")
    assert client.get("/agreements", headers=h).status_code == 401


def test_offline_drafter_requires_local_demo(client, monkeypatch):
    monkeypatch.setenv("AI_PROVIDER", "offline-demo")
    w = Wallet()
    h = login(client, w)
    body = {"brief": BRIEF, "client_wallet": w.address, "freelancer_wallet": Wallet().address,
            "timing_mode": "demo", "milestones": [{"title": "Menu", "amount": "1000000", "deadline": T0 + 900}]}
    r = client.post("/ai/draft", json=body, headers=h)
    assert r.status_code == 503


def _draft_and_create(client, ch, client_wallet, freelancer_wallet, mode="simulated", n=3):
    body = {"brief": BRIEF, "client_wallet": client_wallet, "freelancer_wallet": freelancer_wallet,
            "timing_mode": "demo",
            "milestones": [{"title": f"Part {i}", "amount": str((i + 1) * 1_000_000), "deadline": T0 + 900 * (i + 1)}
                           for i in range(n)]}
    r = client.post("/ai/draft", json=body, headers=ch)
    assert r.status_code == 200, r.text
    draft = r.json()
    return draft, client.post("/agreements", json={"document": draft["document"], "execution_mode": mode}, headers=ch)


def test_full_simulated_flow_without_wallet_or_ai(client, clock, demo_on):
    ch, cw = demo_login(client, "client")
    fh, fw = demo_login(client, "freelancer")
    assert (cw, fw) == (demo_identity("client"), demo_identity("freelancer"))
    draft, r = _draft_and_create(client, ch, cw, fw)
    assert draft["model"] == "offline-demo-template (NOT AI)"
    assert any("NOT by AI" in q for q in draft["questions"])
    assert r.status_code == 200, r.text
    ag = r.json()
    v = ag["versions"][0]
    for h in (ch, fh):  # demo approvals: no wallet signature exists, recorded as unsigned
        r = client.post(f"/agreements/{ag['id']}/approve", json={"version": 1, "hash": v["hash"], "signature": "-"},
                        headers=h)
        assert r.status_code == 200, r.text
    sim = lambda h, **b: client.post(f"/agreements/{ag['id']}/simulate", json=b, headers=h)  # noqa: E731
    assert sim(ch, action="create_and_fund").status_code == 200
    assert sim(fh, action="accept_agreement").status_code == 200
    sub = client.post(f"/agreements/{ag['id']}/milestones/0/submissions",
                      json={"links": ["https://example.com/menu"], "notes": "done"}, headers=fh).json()
    assert sim(fh, action="submit_milestone", milestone_index=0, submission_id=sub["submission_id"]).status_code == 200
    r = client.post(f"/submissions/{sub['submission_id']}/advisory", headers=ch)
    assert r.status_code == 200
    assert {c["verdict"] for c in r.json()["criteria"]} == {"unable_to_verify"}  # offline: never claims "met"
    r = sim(ch, action="approve_milestone", milestone_index=0)
    assert r.json()["escrow"]["milestones"][0]["status"] == "Paid"
    assert all(t["signature"] is None and t["simulated"] for t in r.json()["transactions"])


def test_demo_sessions_cannot_touch_solana_or_real_wallets(client, demo_on):
    ch, cw = demo_login(client, "client")
    _, fw = demo_login(client, "freelancer")
    # devnet agreements are refused
    _, r = _draft_and_create(client, ch, cw, fw, mode="devnet")
    assert r.status_code == 403
    # a real wallet cannot be pulled into a demo agreement
    _, r = _draft_and_create(client, ch, cw, Wallet().address)
    assert r.status_code == 403
    # transaction endpoints are refused before anything else happens
    _, r = _draft_and_create(client, ch, cw, fw)
    ag = r.json()
    assert client.post(f"/agreements/{ag['id']}/tx", json={"signature": "1" * 88}, headers=ch).status_code == 403
    assert client.post(f"/agreements/{ag['id']}/sync", headers=ch).status_code == 403


def test_real_wallet_cannot_use_demo_identities(client, demo_on, provider):
    w = Wallet()
    h = login(client, w)
    from helpers import ai_reply_for, draft_request

    req = draft_request(w.address, demo_identity("freelancer"), 1)
    provider.replies.append(ai_reply_for(req))
    doc = client.post("/ai/draft", json=req, headers=h).json()["document"]
    r = client.post("/agreements", json={"document": doc, "execution_mode": "simulated"}, headers=h)
    assert r.status_code == 403


def test_forged_non_demo_token_for_demo_identity_rejected(client, demo_on):
    import jwt

    from app.config import settings

    token = jwt.encode({"sub": demo_identity("client"), "iat": T0, "exp": T0 + 3600, "iss": "bountymind",
                        "aud": "bountymind-api"}, settings.jwt_secret, algorithm="HS256")
    assert client.get("/agreements", headers={"Authorization": f"Bearer {token}"}).status_code == 401
