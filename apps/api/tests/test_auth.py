from conftest import Wallet, login


def _nonce(client, w):
    return client.post("/auth/nonce", json={"wallet": w.address}).json()["message"]


def test_login_success_and_message_is_domain_bound(client):
    w = Wallet()
    msg = _nonce(client, w)
    assert msg.startswith("localhost:3000 wants you to sign in to BountyMind")
    assert w.address in msg and "Network: devnet" in msg
    r = client.post("/auth/verify", json={"wallet": w.address, "message": msg, "signature": w.sign(msg)})
    assert r.status_code == 200 and r.json()["token_type"] == "bearer"


def test_reused_nonce_rejected(client):
    w = Wallet()
    msg = _nonce(client, w)
    body = {"wallet": w.address, "message": msg, "signature": w.sign(msg)}
    assert client.post("/auth/verify", json=body).status_code == 200
    r = client.post("/auth/verify", json=body)
    assert r.status_code == 401 and "already used" in r.json()["detail"]["message"]


def test_expired_nonce_rejected(client, clock):
    w = Wallet()
    msg = _nonce(client, w)
    clock.advance(301)
    r = client.post("/auth/verify", json={"wallet": w.address, "message": msg, "signature": w.sign(msg)})
    assert r.status_code == 401 and "expired" in r.json()["detail"]["message"]


def test_invalid_signature_rejected_and_nonce_consumed(client):
    w, other = Wallet(), Wallet()
    msg = _nonce(client, w)
    r = client.post("/auth/verify", json={"wallet": w.address, "message": msg, "signature": other.sign(msg)})
    assert r.status_code == 401
    r = client.post("/auth/verify", json={"wallet": w.address, "message": msg, "signature": w.sign(msg)})
    assert r.status_code == 401  # nonce was consumed by the failed attempt


def test_tampered_message_rejected(client):
    w = Wallet()
    msg = _nonce(client, w).replace("devnet", "mainnet")
    r = client.post("/auth/verify", json={"wallet": w.address, "message": msg, "signature": w.sign(msg)})
    assert r.status_code == 401


def test_message_for_other_wallet_rejected(client):
    w, attacker = Wallet(), Wallet()
    msg = _nonce(client, w)
    r = client.post("/auth/verify", json={"wallet": attacker.address, "message": msg, "signature": attacker.sign(msg)})
    assert r.status_code == 401


def test_invalid_wallet_and_tokens(client, clock):
    assert client.post("/auth/nonce", json={"wallet": "not-a-key"}).status_code == 400
    assert client.get("/agreements", headers={"Authorization": "Bearer garbage"}).status_code == 401
    h = login(client, Wallet())
    assert client.get("/agreements", headers=h).status_code == 200
    clock.advance(12 * 3600 + 1)
    assert client.get("/agreements", headers=h).status_code == 401


def test_health_and_ready(client):
    assert client.get("/health").json()["status"] == "ok"
    r = client.get("/ready")
    assert r.status_code == 200 and r.json()["ready"] is True
