"""Solana address derivation in pure Python: on-curve check, PDAs and associated token accounts.

Matches solana_program::Pubkey::find_program_address. Cross-checked against @solana/web3.js
via packages/shared/program-vectors.json.
"""

from __future__ import annotations

import hashlib

import base58

TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
ASSOCIATED_TOKEN_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
SYSTEM_PROGRAM_ID = "11111111111111111111111111111111"

_P = 2**255 - 19
_D = (-121665 * pow(121666, -1, _P)) % _P
_SQRT_M1 = pow(2, (_P - 1) // 4, _P)


def b58decode32(value: str) -> bytes:
    raw = base58.b58decode(value)
    if len(raw) != 32:
        raise ValueError("public key must be 32 bytes")
    return raw


def b58encode(raw: bytes) -> str:
    return base58.b58encode(raw).decode("ascii")


def is_on_curve(point: bytes) -> bool:
    """True if the 32 bytes decompress to a point on the ed25519 curve (dalek semantics)."""
    y = (int.from_bytes(point, "little") & ((1 << 255) - 1)) % _P
    y2 = y * y % _P
    u = (y2 - 1) % _P
    v = (_D * y2 + 1) % _P
    x2 = u * pow(v, _P - 2, _P) % _P
    x = pow(x2, (_P + 3) // 8, _P)
    if (x * x - x2) % _P == 0:
        return True
    x = x * _SQRT_M1 % _P
    return (x * x - x2) % _P == 0


def find_program_address(seeds: list[bytes], program_id: str) -> tuple[str, int]:
    program = b58decode32(program_id)
    for seed in seeds:
        if len(seed) > 32:
            raise ValueError("seed longer than 32 bytes")
    for bump in range(255, -1, -1):
        h = hashlib.sha256()
        for seed in seeds:
            h.update(seed)
        h.update(bytes([bump]))
        h.update(program)
        h.update(b"ProgramDerivedAddress")
        candidate = h.digest()
        if not is_on_curve(candidate):
            return b58encode(candidate), bump
    raise ValueError("no viable bump found")


def escrow_pda(program_id: str, client: str, agreement_id_bytes: bytes) -> tuple[str, int]:
    return find_program_address([b"escrow", b58decode32(client), agreement_id_bytes], program_id)


def associated_token_address(owner: str, mint: str) -> str:
    return find_program_address(
        [b58decode32(owner), b58decode32(TOKEN_PROGRAM_ID), b58decode32(mint)],
        ASSOCIATED_TOKEN_PROGRAM_ID,
    )[0]
