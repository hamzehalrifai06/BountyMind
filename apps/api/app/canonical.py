"""Canonical JSON (RFC 8785 / JCS subset) and SHA-256 hashing for agreement documents.

BountyMind documents never contain floating-point numbers, so this implements the JCS
subset that applies to them:

- objects: keys sorted by UTF-16 code units (JCS section 3.2.3), recursively
- no insignificant whitespace
- strings serialized exactly like ECMAScript JSON.stringify (short escapes for \\b \\f \\n \\r \\t,
  lowercase \\u00xx for other control characters, everything else emitted as raw UTF-8)
- integers only, limited to the IEEE-754 safe range so JavaScript produces identical output
- floats, NaN, lone surrogates and non-string keys are rejected

The TypeScript twin lives in apps/web/src/lib/canonical.ts. Both are checked against
packages/shared/hash-vectors.json.
"""

from __future__ import annotations

import hashlib
import json
from typing import Any

MAX_SAFE_INTEGER = 2**53 - 1


class CanonicalizationError(ValueError):
    pass


def _utf16_key(key: str) -> bytes:
    return key.encode("utf-16-be")


def _check_no_surrogates(value: str) -> None:
    for ch in value:
        if 0xD800 <= ord(ch) <= 0xDFFF:
            raise CanonicalizationError("lone surrogate in string")


def _serialize_string(value: str) -> str:
    _check_no_surrogates(value)
    # ensure_ascii=False matches JSON.stringify: raw UTF-8, same escape set.
    return json.dumps(value, ensure_ascii=False)


def _serialize(value: Any, out: list[str]) -> None:
    if value is None:
        out.append("null")
    elif value is True:
        out.append("true")
    elif value is False:
        out.append("false")
    elif isinstance(value, int):  # bool is handled above
        if abs(value) > MAX_SAFE_INTEGER:
            raise CanonicalizationError("integer outside safe range; use an integer string")
        out.append(str(value))
    elif isinstance(value, float):
        raise CanonicalizationError("floating-point values are not allowed")
    elif isinstance(value, str):
        out.append(_serialize_string(value))
    elif isinstance(value, (list, tuple)):
        out.append("[")
        for i, item in enumerate(value):
            if i:
                out.append(",")
            _serialize(item, out)
        out.append("]")
    elif isinstance(value, dict):
        for k in value:
            if not isinstance(k, str):
                raise CanonicalizationError("object keys must be strings")
            _check_no_surrogates(k)  # must run before UTF-16 sorting
        out.append("{")
        for i, k in enumerate(sorted(value, key=_utf16_key)):
            if i:
                out.append(",")
            out.append(_serialize_string(k))
            out.append(":")
            _serialize(value[k], out)
        out.append("}")
    else:
        raise CanonicalizationError(f"unsupported type: {type(value).__name__}")


def canonicalize(value: Any) -> bytes:
    """Return the canonical UTF-8 bytes of a JSON-compatible value."""
    out: list[str] = []
    _serialize(value, out)
    return "".join(out).encode("utf-8")


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def hash_document(value: Any) -> tuple[bytes, str]:
    """Return (canonical_bytes, sha256 hex) for a document."""
    canonical = canonicalize(value)
    return canonical, sha256_hex(canonical)
