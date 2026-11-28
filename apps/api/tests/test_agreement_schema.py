"""Agreement schema: deterministic business rules that AI output must also pass."""

import copy
import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from app.canonical import hash_document
from app.schemas.agreement import AgreementDocument, check_ready_to_fund

VECTORS = json.loads(
    (Path(__file__).resolve().parents[3] / "packages" / "shared" / "hash-vectors.json").read_text(
        encoding="utf-8"
    )
)
SAMPLE = next(v for v in VECTORS["valid"] if v["name"] == "sample agreement document")


def doc(**changes):
    d = copy.deepcopy(SAMPLE["input"])
    d.update(changes)
    return d


def test_sample_is_valid_and_hash_is_stable():
    parsed = AgreementDocument.model_validate(SAMPLE["input"])
    assert hash_document(parsed.to_hashable())[1] == SAMPLE["sha256"]


def test_amounts_must_sum_to_total():
    with pytest.raises(ValidationError, match="sum exactly"):
        AgreementDocument.model_validate(doc(total_amount="750000001"))


def test_same_wallet_rejected():
    d = doc(freelancer_wallet=SAMPLE["input"]["client_wallet"])
    with pytest.raises(ValidationError, match="different wallets"):
        AgreementDocument.model_validate(d)


@pytest.mark.parametrize("amount", ["0", "-5", "1.5", "007", "18446744073709551616"])
def test_bad_amounts_rejected(amount):
    d = doc()
    d["milestones"][0]["amount"] = amount
    with pytest.raises(ValidationError):
        AgreementDocument.model_validate(d)


def test_more_than_five_milestones_rejected():
    d = doc()
    m = d["milestones"][0]
    d["milestones"] = []
    for i in range(6):
        mm = copy.deepcopy(m)
        mm["index"] = i
        mm["acceptance_criteria"] = [{"id": f"m{i}-c0", "text": "x"}] if i < 5 else [{"id": "m4-c1", "text": "x"}]
        d["milestones"].append(mm)
    with pytest.raises(ValidationError):
        AgreementDocument.model_validate(d)


def test_demo_windows_must_match_preset():
    with pytest.raises(ValidationError, match="preset"):
        AgreementDocument.model_validate(doc(review_window_secs=61))


def test_standard_preset_values():
    d = doc(timing_mode="standard", review_window_secs=345600, grace_period_secs=259200,
            revision_extension_secs=259200)
    AgreementDocument.model_validate(d)


def test_unknown_field_rejected():
    with pytest.raises(ValidationError):
        AgreementDocument.model_validate(doc(extra_field="x"))


def test_invalid_pubkey_rejected():
    with pytest.raises(ValidationError, match="base58"):
        AgreementDocument.model_validate(doc(mint="not-a-key"))


def test_past_deadline_blocks_funding():
    parsed = AgreementDocument.model_validate(SAMPLE["input"])
    assert check_ready_to_fund(parsed, now=1765300000) == ["milestone 0 deadline is in the past"]


@pytest.mark.parametrize("field", ["mint", "total_amount", "milestones", "timing_mode", "version"])
def test_missing_required_field_rejected(field):
    d = doc()
    del d[field]
    with pytest.raises(ValidationError):
        AgreementDocument.model_validate(d)


@pytest.mark.parametrize("amount", ["1e6", " 5", "5 ", "0x10", "", "１２"])
def test_non_decimal_amount_strings_rejected(amount):
    d = doc()
    d["milestones"][0]["amount"] = amount
    with pytest.raises(ValidationError):
        AgreementDocument.model_validate(d)


def test_integer_amount_instead_of_string_rejected():
    d = doc()
    d["milestones"][0]["amount"] = 250000000
    with pytest.raises(ValidationError):
        AgreementDocument.model_validate(d)


def test_float_deadline_rejected():
    d = doc()
    d["milestones"][0]["deadline"] = 1765000000.5
    with pytest.raises(ValidationError):
        AgreementDocument.model_validate(d)
