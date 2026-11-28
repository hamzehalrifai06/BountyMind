"""AI output guards: financial terms cannot be altered, invalid output retried once then rejected."""

import pytest
from conftest import Wallet
from helpers import ai_reply_for, draft_request

from app.ai.advisory import build_advisory
from app.ai.agreements import AIOutputInvalid, DraftRequest, deterministic_issues, draft_agreement
from app.evidence.collect import Evidence

AID = "0f8b6f0e-5a7c-4c1e-9d0b-2b6a1f3e4c5d"
MINT = "So11111111111111111111111111111111111111112"


def _req():
    return DraftRequest.model_validate(draft_request(Wallet().address, Wallet().address, 2))


def test_altered_amount_retried_once_then_rejected(provider):
    req = _req()
    bad = ai_reply_for(req.model_dump(), alter_amount=True)
    provider.replies += [bad, bad]
    with pytest.raises(AIOutputInvalid, match="altered the amount"):
        draft_agreement(provider, req, agreement_id=AID, mint=MINT)
    assert len(provider.calls) == 2
    assert "previous reply was rejected" in provider.calls[1][1]


def test_retry_succeeds_and_user_terms_win(provider):
    req = _req()
    provider.replies += [ai_reply_for(req.model_dump(), alter_amount=True), ai_reply_for(req.model_dump())]
    doc, issues, questions = draft_agreement(provider, req, agreement_id=AID, mint=MINT)
    assert [m.amount for m in doc.milestones] == [m.amount for m in req.milestones]
    assert [m.deadline for m in doc.milestones] == [m.deadline for m in req.milestones]


def test_altered_deadline_and_missing_milestone_rejected(provider):
    req = _req()
    r1 = ai_reply_for(req.model_dump())
    r1["milestones"][1]["deadline"] += 86400
    r2 = ai_reply_for(req.model_dump())
    r2["milestones"] = r2["milestones"][:1]
    provider.replies += [r1, r2]
    with pytest.raises(AIOutputInvalid):
        draft_agreement(provider, req, agreement_id=AID, mint=MINT)


def test_schema_invalid_output_rejected(provider):
    provider.replies += [{"title": "x"}, {"nonsense": True}]
    with pytest.raises(AIOutputInvalid, match="schema"):
        draft_agreement(provider, _req(), agreement_id=AID, mint=MINT)


def test_deterministic_checks_flag_vague_terms_and_missing_exclusions():
    issues = deterministic_issues({"exclusions": [], "milestones": [
        {"acceptance_criteria": [{"id": "m0-c0", "text": "Design looks modern and user-friendly"}]}]})
    fields = [i.field for i in issues]
    assert "exclusions" in fields and "milestones[0].acceptance_criteria[0]" in fields


CRITERIA = [{"id": "m0-c0", "text": "Repo has a README"}, {"id": "m0-c1", "text": "CI passes"}]


def test_advisory_without_evidence_never_calls_ai(provider):
    ev = [Evidence(url="https://example.com", kind="web_page", fetched=False, error="blocked")]
    verdicts, model = build_advisory(provider, criteria=CRITERIA, evidence=ev, notes="trust me")
    assert {v["verdict"] for v in verdicts} == {"unable_to_verify"} and provider.calls == []


def test_advisory_rejects_uncited_and_unfetched_urls(provider):
    ev = [Evidence(url="https://github.com/a/b", kind="github_repo", fetched=True, content={"readme": "hi"})]
    provider.replies.append({"criteria": [
        {"criterion_id": "m0-c0", "verdict": "likely_met", "reasoning": "README present",
         "evidence_urls": ["https://github.com/a/b", "https://evil.example/fake"]},
        {"criterion_id": "m0-c1", "verdict": "not_met", "reasoning": "assumed", "evidence_urls": ["https://x.example"]},
    ]})
    verdicts, _ = build_advisory(provider, criteria=CRITERIA, evidence=ev, notes="")
    assert verdicts[0]["evidence_urls"] == ["https://github.com/a/b"] and verdicts[0]["verdict"] == "likely_met"
    assert verdicts[1]["verdict"] == "unable_to_verify"  # missing evidence is not proof of failure


def test_advisory_must_cover_exact_criteria(provider):
    ev = [Evidence(url="https://example.com", kind="web_page", fetched=True, content={"text": "x"})]
    partial = {"criteria": [{"criterion_id": "m0-c0", "verdict": "likely_met", "reasoning": "r", "evidence_urls": []}]}
    bad_verdict = {"criteria": [
        {"criterion_id": "m0-c0", "verdict": "approved", "reasoning": "r", "evidence_urls": []},
        {"criterion_id": "m0-c1", "verdict": "release_funds", "reasoning": "r", "evidence_urls": []},
    ]}
    provider.replies += [partial, bad_verdict]
    with pytest.raises(AIOutputInvalid):
        build_advisory(provider, criteria=CRITERIA, evidence=ev, notes="")


def test_ai_not_configured_returns_503(client, parties):
    c, ch = parties["client"]
    r = client.post("/ai/draft", json=draft_request(c.address, parties["freelancer"][0].address), headers=ch)
    assert r.status_code == 503
