"""Generate packages/shared/hash-vectors.json.

Vectors 1-4 have hand-written expected canonical strings, so they check the Python
implementation as well as the TypeScript one. Their SHA-256 values are computed here
with hashlib directly from the hand-written strings (not from our canonicalizer).

The sample agreement vector's canonical form is produced by the Python canonicalizer;
the TypeScript test proves the frontend produces byte-identical output.

Run from the repository root:
    apps/api/.venv/Scripts/python packages/shared/generate_hash_vectors.py
"""

import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "apps" / "api"))

from app.canonical import CanonicalizationError, canonicalize  # noqa: E402

SAMPLE_AGREEMENT = {
    "schema_version": "1",
    "agreement_id": "0f8b6f0e-5a7c-4c1e-9d0b-2b6a1f3e4c5d",
    "version": 1,
    "network": "devnet",
    "title": "Landing page for a coffee roastery",
    "summary": "Design and build a responsive landing page with a contact form.",
    "client_wallet": "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
    "freelancer_wallet": "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T",
    "mint": "So11111111111111111111111111111111111111112",
    "decimals": 6,
    "total_amount": "750000000",
    "timing_mode": "demo",
    "review_window_secs": 120,
    "grace_period_secs": 120,
    "revision_extension_secs": 120,
    "scope": ["Single-page responsive site", "Contact form that sends email"],
    "exclusions": ["Hosting costs", "Logo design"],
    "milestones": [
        {
            "index": 0,
            "title": "Design mockup",
            "description": "Figma mockup for desktop and mobile.",
            "amount": "250000000",
            "deadline": 1765000000,
            "deliverables": ["Public Figma link"],
            "acceptance_criteria": [
                {"id": "m0-c0", "text": "Mockup covers desktop (1440px) and mobile (375px) layouts."}
            ],
        },
        {
            "index": 1,
            "title": "Implementation",
            "description": "Next.js implementation of the approved mockup.",
            "amount": "500000000",
            "deadline": 1765600000,
            "deliverables": ["Public GitHub repository", "Live demo URL"],
            "acceptance_criteria": [
                {"id": "m1-c0", "text": "Lighthouse accessibility score is at least 90."},
                {"id": "m1-c1", "text": "Contact form submission returns a success message."},
            ],
        },
    ],
}

HAND_WRITTEN = [
    {
        "name": "nested key ordering",
        "input": {"b": 1, "a": {"d": [3, {"z": True, "y": None}], "c": "x"}},
        "canonical": '{"a":{"c":"x","d":[3,{"y":null,"z":true}]},"b":1}',
    },
    {
        "name": "non-ASCII strings are raw UTF-8",
        "input": {"text": "Türkçe ğüşıİ €", "emoji": "\U0001F680"},
        "canonical": '{"emoji":"\U0001F680","text":"Türkçe ğüşıİ €"}',
    },
    {
        "name": "string escapes match JSON.stringify",
        "input": {"s": 'a\nb\t"q" \\ \x01 \x7f  '},
        "canonical": '{"s":"a\\nb\\t\\"q\\" \\\\ \\u0001 \x7f  "}',
    },
    {
        "name": "keys sorted by UTF-16 code units, not code points",
        "input": {"｡": 3, "\U0001F600": 2, "é": 1},
        "canonical": '{"é":1,"\U0001F600":2,"｡":3}',
    },
    {
        "name": "Arabic and mixed-direction text",
        "input": {
            "mixed": "Milestone ١ – تسليم",
            "ar": "اتفاقية العمل",
        },
        "canonical": '{"ar":"اتفاقية العمل",'
        '"mixed":"Milestone ١ – تسليم"}',
    },
    {
        "name": "empty optional fields are kept, not dropped",
        "input": {"notes": "", "exclusions": [], "meta": {}},
        "canonical": '{"exclusions":[],"meta":{},"notes":""}',
    },
    {
        "name": "integer-string token amounts stay strings",
        "input": {"total_amount": "18446744073709551615", "decimals": 6, "amount": "1"},
        "canonical": '{"amount":"1","decimals":6,"total_amount":"18446744073709551615"}',
    },
    {
        "name": "deeply nested objects and arrays",
        "input": {"z": [{"b": [{"d": 1, "c": [[], {}]}], "a": None}], "a": {"y": {"x": {"w": False}}}},
        "canonical": '{"a":{"y":{"x":{"w":false}}},"z":[{"a":null,"b":[{"c":[[],{}],"d":1}]}]}',
    },
]

# The same object with different key order / whitespace must canonicalize identically.
EQUIVALENT_JSON = [
    '{"b":1,"a":{"d":[3,{"z":true,"y":null}],"c":"x"}}',
    '{ "a" : { "c" : "x" , "d" : [ 3 , { "y" : null , "z" : true } ] } , "b" : 1 }',
    '{"a":{"d":[3,{"y":null,"z":true}],"c":"x"},"b":1}',
]

# JSON text parsed by each language, then canonicalized: every one must be rejected.
INVALID = [
    {"name": "float rejected", "input_json": '{"amount":1.5}'},
    {"name": "exponent float rejected", "input_json": '{"amount":2.5e3}'},
    {"name": "overflowing number rejected", "input_json": '{"amount":1e400}'},
    {"name": "unsafe integer rejected", "input_json": '{"amount":9007199254740992}'},
    {"name": "unsafe negative integer rejected", "input_json": '{"amount":-9007199254740992}'},
    {"name": "lone high surrogate rejected", "input_json": '{"s":"\\ud800"}'},
    {"name": "lone low surrogate rejected", "input_json": '{"s":"a\\udc00b"}'},
    {"name": "lone surrogate in key rejected", "input_json": '{"\\udbff":1}'},
]


def main() -> None:
    vectors = []
    for v in HAND_WRITTEN:
        canonical = v["canonical"].encode("utf-8")
        produced = canonicalize(v["input"])
        if produced != canonical:
            raise SystemExit(f"python canonicalizer disagrees with hand-written vector: {v['name']}")
        vectors.append({**v, "sha256": hashlib.sha256(canonical).hexdigest()})

    sample_canonical = canonicalize(SAMPLE_AGREEMENT)
    vectors.append(
        {
            "name": "sample agreement document",
            "input": SAMPLE_AGREEMENT,
            "canonical": sample_canonical.decode("utf-8"),
            "sha256": hashlib.sha256(sample_canonical).hexdigest(),
        }
    )

    equivalent = [canonicalize(json.loads(t)) for t in EQUIVALENT_JSON]
    if len(set(equivalent)) != 1:
        raise SystemExit("equivalent inputs disagree")
    for v in INVALID:
        try:
            canonicalize(json.loads(v["input_json"]))
        except CanonicalizationError:
            continue
        raise SystemExit(f"python accepted invalid vector: {v['name']}")

    out = {
        "valid": vectors,
        "equivalent": {"inputs_json": EQUIVALENT_JSON, "canonical": equivalent[0].decode("utf-8")},
        "invalid": INVALID,
    }
    path = Path(__file__).with_name("hash-vectors.json")
    path.write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {len(vectors)} valid and {len(INVALID)} invalid vectors to {path}")


if __name__ == "__main__":
    main()
