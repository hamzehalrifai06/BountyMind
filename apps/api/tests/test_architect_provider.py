"""Architect Inference provider: request shape, operation budget, error handling, mixing rules
and secret hygiene. Every HTTP call goes to an httpx.MockTransport; real network access is
blocked for this module, so these tests never spend credits."""

from __future__ import annotations

import json
import logging
from decimal import Decimal
from pathlib import Path

import httpx
import pytest
from conftest import Wallet, login
from helpers import ai_reply_for, draft_request

import app.ai.provider as provider_mod
from app.ai.advisory import build_advisory
from app.ai.agreements import DRAFT_MAX_TOKENS, DRAFT_TASK, AIOutputInvalid, DraftRequest, check_agreement, draft_agreement
from app.ai.provider import AIProviderError, ArchitectProvider, OfflineDemoProvider, get_provider
from app.config import architect_config
from app.errors import ApiError
from app.evidence.collect import Evidence

SENTINEL_KEY = "sk-architect-TESTKEYID-SENTINELSECRETdoNotLeak0123456789"
AID = "0f8b6f0e-5a7c-4c1e-9d0b-2b6a1f3e4c5d"
MINT = "So11111111111111111111111111111111111111112"


# ------------------------------------------------------------------ fixtures / helpers


@pytest.fixture(autouse=True)
def no_real_network(monkeypatch):
    """Any attempt to use a real transport fails the test (MockTransport is unaffected)."""

    def boom(self, request):  # pragma: no cover - only hit on a bug
        raise AssertionError(f"real network access attempted: {request.url.host}")

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", boom)


@pytest.fixture()
def architect_env(monkeypatch):
    monkeypatch.setenv("AI_PROVIDER", "architect")
    monkeypatch.setenv("ARCHITECT_API_KEY", SENTINEL_KEY)
    monkeypatch.setenv("ARCHITECT_MODEL", "test-model-1")
    monkeypatch.setenv("ARCHITECT_BASE_URL", "https://router.test.invalid/v1")
    monkeypatch.setenv("ARCHITECT_CAP_USD", "0.02")


class Router:
    """Scripted fake of the Architect router. Records every request body."""

    def __init__(self, *responses):
        self.responses = list(responses)
        self.requests: list[dict] = []
        self.headers: list[httpx.Headers] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(json.loads(request.content))
        self.headers.append(request.headers)
        if not self.responses:
            raise AssertionError("unexpected extra request to the AI router")
        r = self.responses.pop(0)
        if isinstance(r, Exception):
            raise r
        return r

    @property
    def caps(self) -> list[Decimal]:
        return [Decimal(str(b["exchange"]["cap_usd"])) for b in self.requests]


def ok(content, *, charge: str | None = "0.003", status: str = "settled", raw: bool = False) -> httpx.Response:
    body: dict = {"choices": [{"message": {"content": content if raw else json.dumps(content)}}]}
    if charge is not None:
        body["exchange"] = {"status": status, "charge": {"total_usd": float(charge), "fee_usd": 0.0001}}
    return httpx.Response(200, json=body)


def err(status: int, code: str, *, headers: dict | None = None) -> httpx.Response:
    return httpx.Response(
        status,
        headers=headers or {},
        json={"error": {"message": f"echo {SENTINEL_KEY}", "type": "liquid_error", "code": code}},
    )


def make_provider(router: Router) -> ArchitectProvider:
    return ArchitectProvider(architect_config(), transport=httpx.MockTransport(router))


def req() -> DraftRequest:
    return DraftRequest.model_validate(draft_request(Wallet().address, Wallet().address, 2))


# ------------------------------------------------------------------ request shape


def test_request_shape_auth_cap_schema(architect_env):
    r = req()
    router = Router(ok(ai_reply_for(r.model_dump())))
    p = make_provider(router)
    doc, _, _ = draft_agreement(p, r, agreement_id=AID, mint=MINT)
    assert doc.milestones[0].amount == r.milestones[0].amount
    body = router.requests[0]
    assert router.headers[0]["authorization"] == f"Bearer {SENTINEL_KEY}"
    assert body["model"] == "test-model-1"
    assert body["exchange"] == {"cap_usd": 0.02}
    assert list(body)[-1] == "exchange"
    assert body["response_format"]["type"] == "json_schema"
    assert body["response_format"]["json_schema"]["name"] == "bountymind_agreement_draft"
    assert body["max_tokens"] == DRAFT_MAX_TOKENS == 8000
    assert "stream" not in body
    assert "temperature" not in body
    assert set(body) == {"model", "messages", "max_tokens", "response_format", "exchange"}
    schema = body["response_format"]["json_schema"]["schema"]
    assert schema["required"] == ["title", "summary", "scope", "exclusions", "milestones", "issues", "questions"]


def test_json_object_mode_is_configurable(architect_env, monkeypatch):
    monkeypatch.setenv("ARCHITECT_STRUCTURED_OUTPUT", "json_object")
    r = req()
    router = Router(ok(ai_reply_for(r.model_dump())))
    draft_agreement(make_provider(router), r, agreement_id=AID, mint=MINT)
    assert router.requests[0]["response_format"] == {"type": "json_object"}


# ------------------------------------------------------------------ malformed output


@pytest.mark.parametrize(
    "response",
    [
        ok("this is not json", raw=True),
        ok("[1, 2, 3]", raw=True),
        httpx.Response(200, json={"exchange": {"status": "settled", "charge": {"total_usd": 0.001}}}),
        httpx.Response(200, content=b"<html>bad gateway</html>"),
    ],
    ids=["not-json", "not-object", "no-choices", "html-body"],
)
def test_malformed_responses_fail_safely_without_retry(architect_env, response):
    router = Router(response)
    with pytest.raises(AIProviderError) as e:
        draft_agreement(make_provider(router), req(), agreement_id=AID, mint=MINT)
    assert len(router.requests) == 1
    assert SENTINEL_KEY not in str(e.value)


def test_invalid_output_is_never_retried(architect_env):
    r = req()
    router = Router(ok({"title": "only a title"}, charge="0.003"))  # a 2nd request would fail the test
    with pytest.raises(AIOutputInvalid):
        draft_agreement(make_provider(router), r, agreement_id=AID, mint=MINT)
    assert len(router.requests) == 1
    assert router.caps == [Decimal("0.02")]


def test_altered_amount_is_still_rejected(architect_env):
    r = req()
    bad = ai_reply_for(r.model_dump(), alter_amount=True)
    router = Router(ok(bad, charge="0.002"))
    with pytest.raises(AIOutputInvalid, match="altered the amount"):
        draft_agreement(make_provider(router), r, agreement_id=AID, mint=MINT)
    assert len(router.requests) == 1


# ------------------------------------------------------------------ operation budget


@pytest.mark.parametrize(
    "first",
    [
        ok({"title": "x"}, charge=None),  # no exchange block: charge unknown
        ok({"title": "x"}, charge="0.003", status="pending"),  # not settled
        ok({"title": "x"}, charge="0.0195"),  # nearly spent
        ok({"title": "x"}, charge="0.5"),  # charge above the cap
        ok({"title": "x"}, charge="0"),  # even a zero, settled charge: still no retry
        ok({"title": "x"}, charge="0.003"),  # ordinary charge
    ],
    ids=["charge-unknown", "pending", "budget-nearly-spent", "charge-over-cap", "zero-charge", "normal-charge"],
)
def test_one_attempt_per_operation_whatever_the_charge(architect_env, first):
    router = Router(first)  # a second request would raise "unexpected extra request"
    with pytest.raises(AIOutputInvalid):
        draft_agreement(make_provider(router), req(), agreement_id=AID, mint=MINT)
    assert len(router.requests) == 1


def test_the_single_attempt_is_capped_at_the_operation_budget(architect_env, monkeypatch):
    for cap in ("0.02", "0.01", "0.005"):
        monkeypatch.setenv("ARCHITECT_CAP_USD", cap)
        r = req()
        router = Router(ok(ai_reply_for(r.model_dump()), charge="0.001"))
        draft_agreement(make_provider(router), r, agreement_id=AID, mint=MINT)
        assert router.caps == [Decimal(cap)]


def test_check_and_advisory_make_one_attempt_each(architect_env):
    from app.schemas.agreement import AgreementDocument

    r = req()
    router = Router(ok(ai_reply_for(r.model_dump()), charge="0.001"))
    doc, _, _ = draft_agreement(make_provider(router), r, agreement_id=AID, mint=MINT)

    router = Router(ok({"issues": "nope"}, charge="0.006"))
    with pytest.raises(AIOutputInvalid):
        check_agreement(make_provider(router), AgreementDocument.model_validate(doc.model_dump()))
    assert router.caps == [Decimal("0.02")]
    assert router.requests[0]["response_format"]["json_schema"]["name"] == "bountymind_ambiguity_check"

    router = Router(ok({"issues": []}, charge="0.001"))
    check_agreement(make_provider(router), AgreementDocument.model_validate(doc.model_dump()))
    assert len(router.requests) == 1

    crit = [{"id": "m0-c0", "text": "Site is reachable"}]
    ev = [Evidence(url="https://example.com", kind="web_page", fetched=True, content="hello", error=None)]
    good = {"criteria": [{"criterion_id": "m0-c0", "verdict": "likely_met", "reasoning": "Verified: page loads.",
                          "evidence_urls": ["https://example.com"]}]}
    router = Router(ok({"criteria": []}, charge="0.01"))
    with pytest.raises(AIOutputInvalid):
        build_advisory(make_provider(router), criteria=crit, evidence=ev, notes="")
    assert len(router.requests) == 1

    router = Router(ok(good, charge="0.002"))
    verdicts, model = build_advisory(make_provider(router), criteria=crit, evidence=ev, notes="")
    assert verdicts[0]["verdict"] == "likely_met" and model == "test-model-1"
    assert router.caps == [Decimal("0.02")] and router.requests[0]["max_tokens"] == 2500


# ------------------------------------------------------------------ provider errors


@pytest.mark.parametrize(
    "response,status,code",
    [
        (err(401, "invalid_api_key"), 503, "ai_not_configured"),
        (err(404, "model_not_found"), 503, "ai_not_configured"),
        (err(402, "insufficient_balance"), 402, "ai_insufficient_balance"),
        (err(402, "budget_exhausted"), 402, "ai_budget_exhausted"),
        (err(429, "rate_limited", headers={"Retry-After": "7"}), 429, "ai_rate_limited"),
        (err(400, "no_eligible_offer"), 502, "ai_no_eligible_offer"),
        (err(503, "overloaded", headers={"Retry-After": "2"}), 503, "ai_unavailable"),
        (err(500, "internal_error"), 502, "ai_provider_error"),
        (httpx.Response(502, text=f"<html>{SENTINEL_KEY}</html>"), 502, "ai_provider_error"),
    ],
)
def test_provider_errors_are_mapped_and_never_retried(architect_env, response, status, code):
    router = Router(response)
    with pytest.raises(AIProviderError) as e:
        draft_agreement(make_provider(router), req(), agreement_id=AID, mint=MINT)
    assert (e.value.status, e.value.code) == (status, code)
    assert len(router.requests) == 1
    assert SENTINEL_KEY not in str(e.value) and "echo" not in str(e.value)
    if code == "ai_rate_limited":
        assert e.value.retry_after == 7 and "7 s" in str(e.value)


def _no_offer_response() -> httpx.Response:
    """A no_eligible_offer error whose body also carries sensitive or free-text fields."""
    return httpx.Response(
        400,
        json={
            "error": {
                "message": f"no offer for prompt 'SECRET-PROMPT-TEXT' key {SENTINEL_KEY}",
                "type": "liquid_error",
                "code": "no_eligible_offer",
                "param": "temperature",
                "eligibility": {
                    "excluded": [
                        {"offer_id": "offer-PRIVATE-123", "provider": "acme-private", "reason": "unsupported_parameter",
                         "detail": f"Bearer {SENTINEL_KEY}"},
                        {"offer_id": "offer-PRIVATE-456", "reason": "cap_exceeds_buyer_cap", "price_usd": 9.99},
                        {"offer_id": "offer-PRIVATE-789", "reasons": ["unsupported_parameter", "Bad Reason With Spaces"]},
                        {"reason": f"x{SENTINEL_KEY}"},  # not identifier-shaped -> dropped
                        "region_not_allowed",
                        {"reason": "A" * 100},  # wrong shape -> dropped
                    ]
                },
            }
        },
    )


def test_no_eligible_offer_maps_to_neutral_label_and_keeps_provider_code(architect_env):
    router = Router(_no_offer_response())
    with pytest.raises(AIProviderError) as e:
        draft_agreement(make_provider(router), req(), agreement_id=AID, mint=MINT)
    assert e.value.code == "ai_no_eligible_offer"
    assert e.value.provider_code == "no_eligible_offer"
    assert e.value.exclusion_reasons == ("unsupported_parameter", "cap_exceeds_buyer_cap", "region_not_allowed")
    assert "cap" not in str(e.value).lower()  # the user message no longer blames the cap
    assert len(router.requests) == 1  # never retried


def test_exclusion_codes_logged_without_sensitive_fields(architect_env, caplog):
    caplog.set_level(logging.DEBUG, logger="bountymind.ai")
    router = Router(_no_offer_response())
    with pytest.raises(AIProviderError):
        draft_agreement(make_provider(router), req(), agreement_id=AID, mint=MINT)
    lines = [r.getMessage() for r in caplog.records if r.name == "bountymind.ai"]
    failure = [ln for ln in lines if ln.startswith("AI request failed")]
    assert failure == [
        "AI request failed: status=400 code=ai_no_eligible_offer provider_code=no_eligible_offer "
        "exclusion_reasons=unsupported_parameter,cap_exceeds_buyer_cap,region_not_allowed"
    ]
    log_text = caplog.text
    for secret in (SENTINEL_KEY, "SECRET-PROMPT-TEXT", "offer-PRIVATE", "acme-private", "Bearer", "9.99",
                   "Bad Reason", "bakery", "Authorization"):
        assert secret not in log_text, secret


def test_other_errors_log_provider_code_without_reasons(architect_env, caplog):
    caplog.set_level(logging.DEBUG, logger="bountymind.ai")
    with pytest.raises(AIProviderError) as e:
        draft_agreement(make_provider(Router(err(402, "insufficient_balance"))), req(), agreement_id=AID, mint=MINT)
    assert e.value.provider_code == "insufficient_balance" and e.value.exclusion_reasons == ()
    assert "provider_code=insufficient_balance exclusion_reasons=-" in caplog.text
    assert SENTINEL_KEY not in caplog.text and "echo" not in caplog.text


def test_unknown_or_malformed_error_code_is_not_trusted(architect_env, caplog):
    caplog.set_level(logging.DEBUG, logger="bountymind.ai")
    bad = httpx.Response(400, json={"error": {"code": f"Weird Code {SENTINEL_KEY}", "eligibility": "nope"}})
    with pytest.raises(AIProviderError) as e:
        draft_agreement(make_provider(Router(bad)), req(), agreement_id=AID, mint=MINT)
    assert e.value.code == "ai_provider_error" and e.value.provider_code is None
    assert SENTINEL_KEY not in caplog.text and "Weird" not in caplog.text


@pytest.mark.parametrize("exc", [httpx.ReadTimeout("slow"), httpx.ConnectError("down")])
def test_timeouts_and_connection_errors(architect_env, exc):
    router = Router(exc)
    with pytest.raises(AIProviderError) as e:
        draft_agreement(make_provider(router), req(), agreement_id=AID, mint=MINT)
    assert len(router.requests) == 1
    if isinstance(exc, httpx.TimeoutException):
        assert (e.value.status, e.value.code) == (504, "ai_timeout")


# ------------------------------------------------------------------ configuration


def test_architect_names_win_and_ai_names_are_fallbacks(monkeypatch):
    monkeypatch.setenv("AI_API_KEY", "legacy-key")
    monkeypatch.setenv("AI_MODEL", "legacy-model")
    cfg = architect_config()
    assert (cfg.api_key, cfg.model) == ("legacy-key", "legacy-model")
    monkeypatch.setenv("ARCHITECT_API_KEY", "new-key")
    monkeypatch.setenv("ARCHITECT_MODEL", "new-model")
    cfg = architect_config()
    assert (cfg.api_key, cfg.model) == ("new-key", "new-model")
    assert cfg.cap_nanos == 20_000_000  # default $0.02


@pytest.mark.parametrize("cap", ["0", "-1", "abc", "0.5", "nan"])
def test_invalid_or_excessive_caps_are_refused(architect_env, monkeypatch, cap):
    monkeypatch.setenv("ARCHITECT_CAP_USD", cap)
    assert any("ARCHITECT_CAP_USD" in p for p in architect_config().problems())
    with pytest.raises(ApiError) as e:
        get_provider()
    assert e.value.status_code == 503


def test_missing_key_or_model_is_not_configured(monkeypatch):
    monkeypatch.setenv("AI_PROVIDER", "architect")
    with pytest.raises(ApiError) as e:
        get_provider()
    assert e.value.status_code == 503
    assert "ARCHITECT_API_KEY" in e.value.detail["message"]


# ------------------------------------------------------------------ LOCAL_DEMO / real AI mixing


def test_real_ai_refused_in_local_demo_without_opt_in(architect_env, monkeypatch):
    monkeypatch.setenv("LOCAL_DEMO", "true")
    with pytest.raises(ApiError) as e:
        get_provider()
    assert e.value.status_code == 503 and "LOCAL_DEMO_ALLOW_REAL_AI" in e.value.detail["message"]
    monkeypatch.setenv("LOCAL_DEMO_ALLOW_REAL_AI", "true")
    assert isinstance(get_provider(), ArchitectProvider)


def test_offline_demo_never_outside_local_demo_or_in_production(monkeypatch):
    monkeypatch.setenv("AI_PROVIDER", "offline-demo")
    with pytest.raises(ApiError):
        get_provider()
    monkeypatch.setenv("LOCAL_DEMO", "true")
    assert isinstance(get_provider(), OfflineDemoProvider)
    monkeypatch.setenv("APP_ENV", "production")
    with pytest.raises(ApiError):
        get_provider()
    monkeypatch.setenv("LOCAL_DEMO_ALLOW_REAL_AI", "true")  # opt-in never enables offline-demo
    with pytest.raises(ApiError):
        get_provider()


def test_offline_demo_is_unmetered_and_offline():
    p = OfflineDemoProvider()
    assert p.new_budget().limit_nanos is None
    r = req()
    doc, _, questions = draft_agreement(p, r, agreement_id=AID, mint=MINT)
    assert doc.milestones[0].amount == r.milestones[0].amount
    assert "NOT by AI" in questions[0]


def test_demo_session_with_architect_but_no_opt_in_gets_503(client, architect_env, monkeypatch):
    monkeypatch.setenv("LOCAL_DEMO", "true")
    d = client.post("/auth/demo", json={"role": "client"}).json()
    f = client.get("/health").json()["demo_identities"]["freelancer"]
    body = draft_request(d["wallet"], f, 1)
    r = client.post("/ai/draft", json=body, headers={"Authorization": f"Bearer {d['access_token']}"})
    assert r.status_code == 503
    assert "LOCAL_DEMO_ALLOW_REAL_AI" in r.json()["detail"]["message"]


# ------------------------------------------------------------------ secret hygiene


def _route_through(monkeypatch, router: Router):
    real = ArchitectProvider
    monkeypatch.setattr(provider_mod, "ArchitectProvider", lambda cfg: real(cfg, transport=httpx.MockTransport(router)))


def test_key_never_in_api_responses_errors_health_or_logs(client, architect_env, monkeypatch, caplog):
    caplog.set_level(logging.DEBUG)
    cw, fw = Wallet(), Wallet()
    h = login(client, cw)
    body = draft_request(cw.address, fw.address, 1)

    # success
    _route_through(monkeypatch, Router(ok(ai_reply_for(body), charge="0.001")))
    r = client.post("/ai/draft", json=body, headers=h)
    assert r.status_code == 200, r.text
    assert SENTINEL_KEY not in r.text and r.json()["model"] == "test-model-1"

    # provider errors whose bodies echo the key
    for resp, status in ((err(401, "invalid_api_key"), 503), (err(429, "rate_limited", headers={"Retry-After": "3"}), 429),
                         (httpx.Response(500, text=SENTINEL_KEY), 502)):
        _route_through(monkeypatch, Router(resp))
        r = client.post("/ai/draft", json=body, headers=h)
        assert r.status_code == status
        assert SENTINEL_KEY not in r.text and SENTINEL_KEY not in str(r.headers)

    # timeout
    _route_through(monkeypatch, Router(httpx.ReadTimeout("x")))
    r = client.post("/ai/draft", json=body, headers=h)
    assert r.status_code == 504 and SENTINEL_KEY not in r.text

    health = client.get("/health")
    assert SENTINEL_KEY not in health.text
    assert SENTINEL_KEY not in caplog.text
    assert SENTINEL_KEY not in repr(architect_config()) and SENTINEL_KEY not in repr(get_provider())


def test_key_never_in_frontend_sources_or_bundle():
    web = Path(__file__).resolve().parents[2] / "web"
    roots = [web / "src", web / ".next" / "static", web / ".env.example"]
    needles = ("ARCHITECT_API_KEY", "AI_API_KEY", "sk-architect-")
    scanned = 0
    for root in roots:
        files = [root] if root.is_file() else (root.rglob("*") if root.exists() else [])
        for f in files:
            if f.is_file() and f.suffix in {".ts", ".tsx", ".js", ".mjs", ".json", ".example", ".css", ".html", ""}:
                text = f.read_text(encoding="utf-8", errors="ignore")
                scanned += 1
                for n in needles:
                    assert n not in text, f"{n} found in {f}"
    assert scanned > 0


# ------------------------------------------------------------------ response diagnostics (sanitized logging)

FORBIDDEN_IN_LOGS = (
    SENTINEL_KEY, "Authorization", "Bearer", "coffee roastery", "Coffee roastery", "landing page",
    "Lighthouse", "Milestone 0", "Who provides", "SECRET-CONTENT", "Bakery",
)


def full_response(content, *, finish_reason="stop", structured="passed", model="gemma-4-31b",
                  status="settled", charge=0.0031) -> httpx.Response:
    return httpx.Response(200, json={
        "id": "chatcmpl-abc123",
        "model": model,
        "choices": [{"index": 0, "finish_reason": finish_reason,
                     "message": {"role": "assistant", "content": content}}],
        "usage": {"prompt_tokens": 812, "completion_tokens": 2999,
                  "completion_tokens_details": {"reasoning_tokens": 2400}},
        "exchange": {"job_id": "job_01k9x2", "provider_slug": "acme", "status": status,
                     "charge": {"total_usd": charge, "fee_usd": 0.0001},
                     "answer_checks": {"structured_output": {"result": structured}}},
    })


def _diag_lines(caplog) -> list[str]:
    return [r.getMessage() for r in caplog.records if r.name == "bountymind.ai"]


def _assert_no_sensitive(caplog):
    text = caplog.text
    for s in FORBIDDEN_IN_LOGS:
        assert s not in text, f"sensitive text in logs: {s!r}"


def test_valid_json_logs_full_sanitized_metadata(architect_env, caplog):
    caplog.set_level(logging.DEBUG, logger="bountymind.ai")
    r = req()
    router = Router(full_response(json.dumps(ai_reply_for(r.model_dump()))))
    draft_agreement(make_provider(router), r, agreement_id=AID, mint=MINT)
    [line] = _diag_lines(caplog)
    assert line.startswith("AI call ok:")
    for part in ("http_status=200", "configured_model=test-model-1", "job_id=job_01k9x2", "model=gemma-4-31b",
                 "provider=acme", "exchange_status=settled", "structured_output=passed", "finish_reason=stop",
                 "content_type=str", "content_empty=False", "starts_with_brace=True", "starts_with_fence=False",
                 "ends_with_brace=True", "prompt_tokens=812", "completion_tokens=2999", "reasoning_tokens=2400",
                 "charge_usd=0.0031", "recorded_charge_usd=0.003100"):
        assert part in line, part
    _assert_no_sensitive(caplog)


@pytest.mark.parametrize(
    "content,finish,reason,flags",
    [
        ("", "stop", "content_empty", ["content_empty=True", "content_len=0"]),
        ("   \n ", "stop", "content_empty", ["content_empty=True"]),
        ('```json\n{"title": "SECRET-CONTENT"}\n```', "stop", "json_decode_error_at_char_0",
         ["starts_with_fence=True", "starts_with_brace=False"]),
        ("Sure! Here is your Bakery agreement draft.", "stop", "json_decode_error_at_char_0",
         ["starts_with_brace=False", "starts_with_fence=False"]),
        (None, "stop", "content_null", ["content_type=null", "content_len=-"]),
        (["SECRET-CONTENT"], "stop", "content_not_string", ["content_type=list"]),
        ('["SECRET-CONTENT"]', "stop", "json_not_object_list", ["starts_with_brace=False"]),
    ],
    ids=["empty", "whitespace", "markdown-fenced", "plain-text", "null", "list-content", "json-array"],
)
def test_unusable_content_is_diagnosed_not_repaired_or_retried(architect_env, caplog, content, finish, reason, flags):
    caplog.set_level(logging.DEBUG, logger="bountymind.ai")
    router = Router(full_response(content, finish_reason=finish, structured="cut" if finish == "length" else "unchecked"))
    with pytest.raises(AIProviderError) as e:
        draft_agreement(make_provider(router), req(), agreement_id=AID, mint=MINT)
    assert e.value.code == "ai_invalid_output"
    assert len(router.requests) == 1  # never retried
    [line] = _diag_lines(caplog)
    assert line.startswith(f"AI response unusable: reason={reason}")
    for f in flags:
        assert f in line, f
    assert "job_id=job_01k9x2" in line and "charge_usd=0.0031" in line
    _assert_no_sensitive(caplog)


@pytest.mark.parametrize(
    "body,reason",
    [
        ({"exchange": {"status": "settled", "charge": {"total_usd": 0.001}}}, "missing_choices_or_message"),
        ({"choices": []}, "missing_choices_or_message"),
        ({"choices": [{"finish_reason": "stop"}]}, "missing_choices_or_message"),
        ({"choices": "nope", "model": 42, "usage": "lots", "exchange": ["x"]}, "missing_choices_or_message"),
    ],
    ids=["no-choices", "empty-choices", "no-message", "wrong-types"],
)
def test_missing_or_unexpected_fields_are_handled(architect_env, caplog, body, reason):
    caplog.set_level(logging.DEBUG, logger="bountymind.ai")
    router = Router(httpx.Response(200, json=body))
    with pytest.raises(AIProviderError) as e:
        draft_agreement(make_provider(router), req(), agreement_id=AID, mint=MINT)
    assert e.value.code == "ai_invalid_output" and len(router.requests) == 1
    [line] = _diag_lines(caplog)
    assert f"reason={reason}" in line and "model=-" in line
    _assert_no_sensitive(caplog)


def test_untrusted_metadata_values_are_not_logged(architect_env, caplog):
    caplog.set_level(logging.DEBUG, logger="bountymind.ai")
    resp = full_response("not json", model=f"evil model {SENTINEL_KEY}", structured="Passed With Notes")
    with pytest.raises(AIProviderError):
        draft_agreement(make_provider(Router(resp)), req(), agreement_id=AID, mint=MINT)
    [line] = _diag_lines(caplog)
    assert " model=- " in line and "structured_output=-" in line
    _assert_no_sensitive(caplog)


def test_non_json_http_body_is_logged_safely(architect_env, caplog):
    caplog.set_level(logging.DEBUG, logger="bountymind.ai")
    resp = httpx.Response(200, content=f"<html>{SENTINEL_KEY} Bakery</html>".encode(), headers={"content-type": "text/html"})
    with pytest.raises(AIProviderError):
        draft_agreement(make_provider(Router(resp)), req(), agreement_id=AID, mint=MINT)
    [line] = _diag_lines(caplog)
    assert "reason=body_not_json" in line and "content_type_header=text/html" in line
    _assert_no_sensitive(caplog)


def test_request_format_unchanged_by_diagnostics(architect_env):
    r = req()
    router = Router(full_response(json.dumps(ai_reply_for(r.model_dump()))))
    draft_agreement(make_provider(router), r, agreement_id=AID, mint=MINT)
    body = router.requests[0]
    assert set(body) == {"model", "messages", "max_tokens", "response_format", "exchange"}
    assert body["max_tokens"] == DRAFT_MAX_TOKENS and body["exchange"] == {"cap_usd": 0.02}


# ------------------------------------------------------------------ output truncated at the token limit
# Incident: glm-5.3-flash via the "boundless" offer, HTTP 200, finish_reason=length,
# completion_tokens=3000 of which reasoning_tokens=2564, structured_output=cut, and the JSON
# reply cut off (json_decode_error_at_char_2042). Reasoning counts toward max_tokens.


def truncated_response(content, *, finish_reason="length", structured="cut", completion=3000, reasoning=2564):
    return httpx.Response(200, json={
        "id": "chatcmpl-trunc1",
        "model": "glm-5.3-flash",
        "choices": [{"index": 0, "finish_reason": finish_reason,
                     "message": {"role": "assistant", "content": content}}],
        "usage": {"prompt_tokens": 950, "completion_tokens": completion,
                  "completion_tokens_details": {"reasoning_tokens": reasoning}},
        "exchange": {"job_id": "job_trunc1", "provider_slug": "boundless", "status": "settled",
                     "charge": {"total_usd": 0.0005, "fee_usd": 0.00002},
                     "answer_checks": {"structured_output": {"result": structured}}},
    })


def _cut_json(r: DraftRequest, at: int = 2042) -> str:
    """The reply cut off mid-JSON, at char `at` (as in the incident) or earlier if it is shorter."""
    full = json.dumps(ai_reply_for(r.model_dump()))
    return full[: min(at, len(full) // 2)]


def test_draft_reserves_room_for_reasoning_within_the_same_cap(architect_env):
    r = req()
    router = Router(full_response(json.dumps(ai_reply_for(r.model_dump()))))
    draft_agreement(make_provider(router), r, agreement_id=AID, mint=MINT)
    body = router.requests[0]
    assert body["max_tokens"] == DRAFT_MAX_TOKENS and DRAFT_MAX_TOKENS > 3000 + 2564
    assert body["exchange"] == {"cap_usd": 0.02}  # spending cap unchanged


def test_incident_length_truncated_reply_gets_actionable_error_one_attempt(architect_env, caplog):
    caplog.set_level(logging.DEBUG, logger="bountymind.ai")
    r = req()
    cut = _cut_json(r)
    with pytest.raises(json.JSONDecodeError):
        json.loads(cut)  # the reply really is incomplete JSON, as in the incident
    router = Router(truncated_response(cut))
    provider = make_provider(router)
    budget = provider.new_budget()
    with pytest.raises(AIProviderError) as e:
        provider.complete_json("system", "user", task=DRAFT_TASK, budget=budget)
    err_ = e.value
    assert err_.code == "ai_output_truncated" and err_.status == 502
    msg = str(err_)
    assert f"output limit of {DRAFT_MAX_TOKENS} tokens" in msg and "2564 of them on hidden reasoning" in msg
    assert "no automatic retry" in msg and "ARCHITECT_MODEL" in msg
    assert SENTINEL_KEY not in msg and "SECRET" not in msg and "Bakery" not in msg
    # one paid attempt, its reported charge recorded, nothing left for a retry
    assert len(router.requests) == 1 and budget.attempts == 1 and budget.charges == [500_000]
    assert not budget.can_attempt()
    [line] = _diag_lines(caplog)
    assert line.startswith("AI response unusable: reason=output_truncated")
    for part in ("finish_reason=length", "structured_output=cut", "completion_tokens=3000", "reasoning_tokens=2564",
                 "model=glm-5.3-flash", "provider=boundless"):
        assert part in line, part
    _assert_no_sensitive(caplog)


def test_draft_operation_with_truncated_reply_is_never_retried_or_accepted(architect_env):
    r = req()
    router = Router(truncated_response(_cut_json(r)))
    with pytest.raises(AIProviderError) as e:
        draft_agreement(make_provider(router), r, agreement_id=AID, mint=MINT)
    assert e.value.code == "ai_output_truncated"
    assert len(router.requests) == 1  # the Router would fail the test on a second request


@pytest.mark.parametrize(
    "content,finish,structured",
    [
        ("COMPLETE", "length", "cut"),         # parses as complete JSON but was still cut: rejected
        ("COMPLETE", "length", "passed"),      # finish_reason alone is enough
        ("COMPLETE", "stop", "cut"),           # router's "cut" check alone is enough
        ("", "length", "cut"),                 # thinking used the whole limit: empty answer
        (None, "length", "cut"),
    ],
    ids=["valid-json-but-length", "length-only", "cut-only", "empty", "null"],
)
def test_any_truncated_reply_is_rejected_even_if_it_parses(architect_env, content, finish, structured):
    r = req()
    if content == "COMPLETE":
        content = json.dumps(ai_reply_for(r.model_dump()))
        assert isinstance(json.loads(content), dict)
    router = Router(truncated_response(content, finish_reason=finish, structured=structured))
    with pytest.raises(AIProviderError) as e:
        draft_agreement(make_provider(router), r, agreement_id=AID, mint=MINT)
    assert e.value.code == "ai_output_truncated" and len(router.requests) == 1


def test_reasoning_heavy_but_complete_reply_now_succeeds(architect_env):
    # Same model behaviour as the incident (2564 reasoning tokens) but the answer finished within
    # the new limit: the draft is accepted and still passes every deterministic check.
    r = req()
    router = Router(truncated_response(json.dumps(ai_reply_for(r.model_dump())), finish_reason="stop",
                                       structured="passed", completion=3900, reasoning=2564))
    doc, _, _ = draft_agreement(make_provider(router), r, agreement_id=AID, mint=MINT)
    assert [m.amount for m in doc.milestones] == [m.amount for m in r.milestones]
    assert doc.mint == MINT and doc.decimals == 6 and len(router.requests) == 1


def test_truncated_reply_does_not_bypass_amount_checks(architect_env):
    # A complete, non-truncated reply that alters an amount is still rejected as before.
    r = req()
    reply = ai_reply_for(r.model_dump())
    reply["milestones"][0]["amount"] = "1"
    router = Router(truncated_response(json.dumps(reply), finish_reason="stop", structured="passed"))
    with pytest.raises(AIOutputInvalid, match="altered the amount"):
        draft_agreement(make_provider(router), r, agreement_id=AID, mint=MINT)
    assert len(router.requests) == 1


def test_api_returns_actionable_truncation_error(client, architect_env, monkeypatch):
    cw, fw = Wallet(), Wallet()
    h = login(client, cw)
    body = draft_request(cw.address, fw.address, 2)
    r_model = DraftRequest.model_validate(body)
    _route_through(monkeypatch, Router(truncated_response(_cut_json(r_model))))
    resp = client.post("/ai/draft", json=body, headers=h)
    assert resp.status_code == 502, resp.text
    detail = resp.json()["detail"]
    assert detail["code"] == "ai_output_truncated"
    assert f"output limit of {DRAFT_MAX_TOKENS} tokens" in detail["message"]
    assert SENTINEL_KEY not in resp.text
