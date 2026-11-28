"""Read-only Solana JSON-RPC access. The backend never signs or sends transactions."""

from __future__ import annotations

import base64
from typing import Any, Protocol

import httpx

from app.config import settings


class ChainUnavailable(Exception):
    pass


class ChainReader(Protocol):
    def get_transaction(self, signature: str) -> dict[str, Any] | None: ...

    def get_account(self, address: str) -> tuple[str, bytes] | None:
        """Return (owner_program, data) or None if the account does not exist."""
        ...

    def get_token_balance(self, address: str) -> int | None: ...


class SolanaRpcReader:
    def __init__(self, url: str | None = None, timeout: float = 15.0):
        self.url = url or settings.solana_rpc_url
        self.timeout = timeout

    def _call(self, method: str, params: list) -> Any:
        try:
            resp = httpx.post(
                self.url,
                json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params},
                timeout=self.timeout,
            )
            resp.raise_for_status()
            body = resp.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise ChainUnavailable(f"{method} failed: {type(exc).__name__}") from exc
        if "error" in body:
            raise ChainUnavailable(f"{method} error: {body['error'].get('message', 'unknown')}")
        return body.get("result")

    def get_transaction(self, signature: str) -> dict[str, Any] | None:
        # commitment "confirmed": unconfirmed transactions are not returned at all.
        return self._call(
            "getTransaction",
            [signature, {"encoding": "json", "commitment": "confirmed", "maxSupportedTransactionVersion": 0}],
        )

    def get_account(self, address: str) -> tuple[str, bytes] | None:
        result = self._call("getAccountInfo", [address, {"encoding": "base64", "commitment": "confirmed"}])
        value = result and result.get("value")
        if not value:
            return None
        return value["owner"], base64.b64decode(value["data"][0])

    def get_token_balance(self, address: str) -> int | None:
        try:
            result = self._call("getTokenAccountBalance", [address, {"commitment": "confirmed"}])
        except ChainUnavailable:
            return None
        return int(result["value"]["amount"]) if result else None


_reader: ChainReader | None = None


def get_chain_reader() -> ChainReader:
    global _reader
    if _reader is None:
        _reader = SolanaRpcReader()
    return _reader
