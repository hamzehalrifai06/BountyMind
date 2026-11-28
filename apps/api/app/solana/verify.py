"""Strict verification of a confirmed BountyMind transaction against an agreement.

Nothing the frontend says about the transaction is trusted. The verifier fetches it from the
chain itself and checks:
- it is confirmed and did not fail
- it contains exactly one top-level BountyMind instruction (with the expected program id)
- the decoded instruction, its accounts (escrow PDA, vault ATA, mint, token program, payout
  account) and its required signer match the agreement
- the arguments match the agreed document version / stored submission / stored rejection
- the resulting escrow account (owner, discriminator, parties, mint, id, hash) matches, and
  the instruction's effect is visible in it
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from typing import Any

import base58

from app.solana.layout import ACCOUNTS, EscrowState, LayoutError, decode_escrow, decode_instruction
from app.solana.pda import (
    ASSOCIATED_TOKEN_PROGRAM_ID,
    SYSTEM_PROGRAM_ID,
    TOKEN_PROGRAM_ID,
    associated_token_address,
    escrow_pda,
)
from app.solana.rpc import ChainReader


class VerificationError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def _fail(code: str, message: str) -> VerificationError:
    return VerificationError(code, message)


@dataclass
class AgreementContext:
    agreement_id: str  # uuid string
    client: str
    freelancer: str
    program_id: str
    mint: str
    document: dict[str, Any]  # the version being funded / already funded
    document_hash: str
    known_submission_hashes: dict[int, set[str]]  # milestone index -> content hashes on record
    known_rejections: dict[int, dict[str, int]]  # milestone index -> {reason_hash: criterion_index}


@dataclass
class VerifiedTransaction:
    signature: str
    instruction: str
    args: dict[str, Any]
    accounts: dict[str, str]
    signer: str
    block_time: int | None
    escrow: EscrowState
    escrow_pda: str
    vault: str
    vault_balance: int | None


def expected_addresses(ctx: AgreementContext) -> tuple[str, str]:
    escrow, _ = escrow_pda(ctx.program_id, ctx.client, uuid.UUID(ctx.agreement_id).bytes)
    return escrow, associated_token_address(escrow, ctx.mint)


def escrow_account_exists(reader: ChainReader, *, program_id: str, client: str, agreement_id: str) -> bool:
    """Whether this agreement's escrow PDA holds an account owned by the BountyMind program.

    Version-independent: the PDA is derived from the client and the agreement id only. An
    account at that address owned by anything else (e.g. lamports sent to the address by a third
    party, which creates a system-owned account) does NOT count, so it cannot be used to block
    an agreement. Raises ChainUnavailable if the chain cannot be read.
    """
    escrow_addr, _ = escrow_pda(program_id, client, uuid.UUID(agreement_id).bytes)
    account = reader.get_account(escrow_addr)
    return account is not None and account[0] == program_id


def read_escrow_unbound(
    reader: ChainReader, *, program_id: str, client: str, freelancer: str, mint: str, agreement_id: str
) -> tuple[str, str, EscrowState]:
    """Read and validate an agreement's escrow account WITHOUT assuming which version it funds.

    Checks address (PDA of client + agreement id), owner (the BountyMind program), account
    discriminator/layout, parties, mint and agreement id. The agreement hash and version are
    returned for the caller to bind to a stored version; they are NOT trusted here.
    """
    escrow_addr, _ = escrow_pda(program_id, client, uuid.UUID(agreement_id).bytes)
    vault = associated_token_address(escrow_addr, mint)
    account = reader.get_account(escrow_addr)
    if account is None:
        raise _fail("escrow_not_found", "escrow account does not exist on-chain")
    owner, data = account
    if owner != program_id:
        raise _fail("escrow_wrong_owner", "escrow account is not owned by the BountyMind program")
    try:
        state = decode_escrow(data)
    except LayoutError as exc:
        raise _fail("escrow_decode_failed", str(exc))
    if (state.client, state.freelancer, state.mint) != (client, freelancer, mint):
        raise _fail("escrow_mismatch", "on-chain parties or mint differ from the agreement")
    if state.agreement_id != uuid.UUID(agreement_id).bytes.hex():
        raise _fail("escrow_mismatch", "on-chain agreement id differs")
    return escrow_addr, vault, state


def read_escrow(reader: ChainReader, ctx: AgreementContext) -> tuple[str, str, EscrowState, int | None]:
    """Read and validate the escrow account for an agreement (used by /tx and /sync)."""
    escrow_addr, vault, state = read_escrow_unbound(
        reader, program_id=ctx.program_id, client=ctx.client, freelancer=ctx.freelancer, mint=ctx.mint,
        agreement_id=ctx.agreement_id,
    )
    if state.version != ctx.document["version"]:
        raise _fail(
            "agreement_version_mismatch",
            f"on-chain agreement version {state.version} differs from the recorded version {ctx.document['version']}",
        )
    if state.agreement_hash != ctx.document_hash:
        raise _fail("agreement_hash_mismatch", "on-chain agreement hash differs from the recorded agreement hash")
    return escrow_addr, vault, state, reader.get_token_balance(vault)


def _message_keys(tx: dict[str, Any]) -> tuple[list[str], int]:
    msg = tx["transaction"]["message"]
    keys = list(msg["accountKeys"])
    loaded = (tx.get("meta") or {}).get("loadedAddresses") or {}
    keys += loaded.get("writable", []) + loaded.get("readonly", [])
    return keys, msg["header"]["numRequiredSignatures"]


def _check_create(args: dict, ctx: AgreementContext) -> None:
    doc = ctx.document
    expected = {
        "agreement_id": uuid.UUID(ctx.agreement_id).bytes.hex(),
        "agreement_hash": ctx.document_hash,
        "version": doc["version"],
        "freelancer": ctx.freelancer,
        "total_amount": int(doc["total_amount"]),
        "review_window_secs": doc["review_window_secs"],
        "grace_period_secs": doc["grace_period_secs"],
        "revision_extension_secs": doc["revision_extension_secs"],
        "milestones": [
            {"amount": int(m["amount"]), "deadline": m["deadline"], "criteria_count": len(m["acceptance_criteria"])}
            for m in doc["milestones"]
        ],
    }
    for key, value in expected.items():
        if args.get(key) != value:
            raise _fail("argument_mismatch", f"create_and_fund argument '{key}' does not match the approved agreement")


def verify_transaction(reader: ChainReader, signature: str, ctx: AgreementContext) -> VerifiedTransaction:
    try:
        if len(base58.b58decode(signature)) != 64:
            raise ValueError
    except ValueError:
        raise _fail("invalid_signature", "not a valid transaction signature")

    tx = reader.get_transaction(signature)
    if tx is None:
        raise _fail("tx_not_confirmed", "transaction not found at 'confirmed' commitment")
    meta = tx.get("meta") or {}
    if meta.get("err") is not None:
        raise _fail("tx_failed", "transaction failed on-chain")
    if signature not in tx["transaction"].get("signatures", []):
        raise _fail("tx_mismatch", "RPC returned a different transaction")

    keys, num_signers = _message_keys(tx)
    ours = [
        ix
        for ix in tx["transaction"]["message"]["instructions"]
        if keys[ix["programIdIndex"]] == ctx.program_id
    ]
    if len(ours) != 1:
        raise _fail("unexpected_instructions", "transaction must contain exactly one BountyMind instruction")
    ix = ours[0]
    try:
        name, args = decode_instruction(base58.b58decode(ix["data"]))
    except (LayoutError, ValueError) as exc:
        raise _fail("decode_failed", f"cannot decode instruction: {exc}")

    names = ACCOUNTS[name]
    if len(ix["accounts"]) < len(names):
        raise _fail("account_mismatch", "instruction has too few accounts")
    accounts = {n: keys[i] for n, i in zip(names, ix["accounts"])}
    signer_indexes = {ix["accounts"][names.index(n)] for n in names if n in ("client", "freelancer", "signer")}
    signer_name = next(n for n in names if n in ("client", "freelancer", "signer"))
    signer = accounts[signer_name]
    if not all(i < num_signers for i in signer_indexes):
        raise _fail("signer_missing", "required signer did not sign the transaction")

    escrow_addr, vault = expected_addresses(ctx)
    if accounts["escrow"] != escrow_addr:
        raise _fail("account_mismatch", "escrow account is not this agreement's PDA")
    if "mint" in accounts and accounts["mint"] != ctx.mint:
        raise _fail("account_mismatch", "token mint is not the configured BountyMind mint")
    if "vault" in accounts and accounts["vault"] != vault:
        raise _fail("account_mismatch", "vault is not the escrow PDA's associated token account")
    if "token_program" in accounts and accounts["token_program"] != TOKEN_PROGRAM_ID:
        raise _fail("account_mismatch", "token program is not the classic SPL Token program")
    if name == "create_and_fund" and (
        accounts["associated_token_program"] != ASSOCIATED_TOKEN_PROGRAM_ID
        or accounts["system_program"] != SYSTEM_PROGRAM_ID
    ):
        raise _fail("account_mismatch", "unexpected system or associated token program")

    # Role of the signer.
    client_roles = ("create_and_fund", "cancel_before_accept", "reject_milestone", "reclaim_expired", "approve_milestone")
    expected_signer = ctx.client if name in client_roles else ctx.freelancer
    if signer != expected_signer:
        raise _fail("wrong_signer", f"{name} must be signed by the {'client' if expected_signer == ctx.client else 'freelancer'}")

    # Token destinations (the program checks ownership; we additionally require the ATAs the UI uses).
    if "client_token" in accounts and accounts["client_token"] != associated_token_address(ctx.client, ctx.mint):
        raise _fail("account_mismatch", "client token account is not the client's associated token account")
    if "freelancer_token" in accounts and accounts["freelancer_token"] != associated_token_address(
        ctx.freelancer, ctx.mint
    ):
        raise _fail("account_mismatch", "payout account is not the freelancer's associated token account")

    # Arguments.
    count = len(ctx.document["milestones"])
    if "index" in args and not 0 <= args["index"] < count:
        raise _fail("argument_mismatch", "milestone index out of range")
    if name == "create_and_fund":
        _check_create(args, ctx)
    elif name == "accept_agreement":
        if args["expected_hash"] != ctx.document_hash or args["expected_version"] != ctx.document["version"]:
            raise _fail("argument_mismatch", "accepted hash/version differ from the funded agreement")
    elif name == "submit_milestone":
        if args["submission_hash"] not in ctx.known_submission_hashes.get(args["index"], set()):
            raise _fail("unknown_submission", "submission hash does not match any submission on record")
    elif name == "reject_milestone":
        known = ctx.known_rejections.get(args["index"], {})
        if known.get(args["reason_hash"]) != args["criterion_index"]:
            raise _fail("unknown_rejection", "reason hash / criterion do not match a rejection on record")

    # Resulting on-chain state.
    escrow_addr, vault, state, balance = read_escrow(reader, ctx)
    if name in ("approve_milestone", "claim_after_timeout"):
        if state.milestones[args["index"]].status != "Paid":
            raise _fail("state_mismatch", "milestone is not Paid on-chain")
    elif name == "reclaim_expired":
        if state.milestones[args["index"]].status != "Refunded":
            raise _fail("state_mismatch", "milestone is not Refunded on-chain")
    elif name == "cancel_before_accept":
        if state.status != "Cancelled":
            raise _fail("state_mismatch", "escrow is not Cancelled on-chain")
    elif name == "accept_agreement":
        if state.status == "AwaitingAcceptance":
            raise _fail("state_mismatch", "escrow is still awaiting acceptance on-chain")

    return VerifiedTransaction(
        signature=signature,
        instruction=name,
        args=args,
        accounts=accounts,
        signer=signer,
        block_time=tx.get("blockTime"),
        escrow=state,
        escrow_pda=escrow_addr,
        vault=vault,
        vault_balance=balance,
    )
