"""Python side of the cross-language hash check (see packages/shared/hash-vectors.json)."""

import copy
import json
from pathlib import Path

import pytest

from app.canonical import CanonicalizationError, canonicalize, hash_document

VECTORS = json.loads(
    (Path(__file__).resolve().parents[3] / "packages" / "shared" / "hash-vectors.json").read_text(
        encoding="utf-8"
    )
)


@pytest.mark.parametrize("vector", VECTORS["valid"], ids=lambda v: v["name"])
def test_valid_vectors(vector):
    canonical, digest = hash_document(vector["input"])
    assert canonical.decode("utf-8") == vector["canonical"]
    assert digest == vector["sha256"]


@pytest.mark.parametrize("vector", VECTORS["invalid"], ids=lambda v: v["name"])
def test_invalid_vectors(vector):
    with pytest.raises(CanonicalizationError):
        canonicalize(json.loads(vector["input_json"]))


def test_equivalent_inputs_share_one_canonical_form():
    eq = VECTORS["equivalent"]
    for text in eq["inputs_json"]:
        assert canonicalize(json.loads(text)).decode("utf-8") == eq["canonical"]


def test_lone_surrogate_rejected():
    with pytest.raises(CanonicalizationError):
        canonicalize({"s": "\ud800"})


def test_modified_agreement_changes_hash():
    sample = next(v for v in VECTORS["valid"] if v["name"] == "sample agreement document")
    changed = copy.deepcopy(sample["input"])
    changed["milestones"][1]["amount"] = "500000001"
    assert hash_document(changed)[1] != sample["sha256"]
