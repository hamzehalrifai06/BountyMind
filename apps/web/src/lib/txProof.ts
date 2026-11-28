/**
 * On-chain proof for the UI: Explorer links for the configured cluster and the outcome model of
 * an escrow action. Pure logic (no React, no RPC, no runtime imports) so it is unit-tested with
 * `node --test`.
 *
 * Only real, confirmed Solana TRANSACTION signatures ever reach a "confirmed" outcome. Wallet
 * MESSAGE signatures (sign-in, agreement-version approval) are never modelled here and never get
 * an Explorer link: they are not transactions and are not on-chain.
 */

export type ExplorerCluster = "devnet" | "testnet" | "mainnet-beta" | "custom";

export interface ClusterInfo {
  cluster: ExplorerCluster;
  /** Human label for the network badge, e.g. "Solana Devnet". */
  label: string;
  /** Query string appended to Explorer URLs ("" for mainnet-beta). */
  query: string;
}

/**
 * Derive the Explorer cluster from the configured RPC URL. BountyMind targets Devnet, so an empty
 * or unparseable value falls back to Devnet. Local/custom RPCs use Explorer's custom-cluster mode.
 */
export function clusterFromRpcUrl(rpcUrl: string | null | undefined): ClusterInfo {
  const devnet: ClusterInfo = { cluster: "devnet", label: "Solana Devnet", query: "?cluster=devnet" };
  if (!rpcUrl) return devnet;
  let host: string;
  try {
    host = new URL(rpcUrl).hostname.toLowerCase();
  } catch {
    return devnet;
  }
  if (host.includes("devnet")) return devnet;
  if (host.includes("testnet")) return { cluster: "testnet", label: "Solana Testnet", query: "?cluster=testnet" };
  if (host.includes("mainnet")) return { cluster: "mainnet-beta", label: "Solana Mainnet", query: "" };
  if (host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0" || host === "[::1]") {
    return { cluster: "custom", label: "Local validator", query: `?cluster=custom&customUrl=${encodeURIComponent(rpcUrl)}` };
  }
  // Unknown provider hostname (e.g. a paid RPC): default to the network BountyMind is built for.
  return devnet;
}

export function explorerTxUrlFor(signature: string, info: ClusterInfo): string {
  return `https://explorer.solana.com/tx/${encodeURIComponent(signature)}${info.query}`;
}

export function explorerAddressUrlFor(address: string, info: ClusterInfo): string {
  return `https://explorer.solana.com/address/${encodeURIComponent(address)}${info.query}`;
}

/** "3EDLMo…4EDjGHY" — readable at a glance; the full value is always available for copying. */
export function shortSignature(signature: string, head = 8, tail = 8): string {
  return signature.length > head + tail + 1 ? `${signature.slice(0, head)}…${signature.slice(-tail)}` : signature;
}

/** Base58 string that could be a Solana transaction signature (64 bytes → 87 or 88 chars). */
export function looksLikeTxSignature(value: unknown): value is string {
  return typeof value === "string" && /^[1-9A-HJ-NP-Za-km-z]{86,88}$/.test(value);
}

// ---- Escrow action outcome ---------------------------------------------------------------

/**
 * pending      — waiting for wallet / chain / backend; NOT a success, no signature shown.
 * confirmed    — transaction confirmed on-chain with no error AND verified by the backend.
 * unverified   — confirmed on-chain, but the backend could not verify/record it (not a success).
 * failed       — not confirmed (rejected in wallet, failed on-chain, or never sent).
 * simulated    — simulated agreement: no transaction exists, so there is no signature.
 */
export type TxOutcome =
  | { status: "pending"; label: string }
  | { status: "confirmed"; label: string; signature: string; at: number }
  | { status: "unverified"; label: string; signature: string; message: string; at: number }
  | { status: "failed"; label: string; message: string; at: number }
  | { status: "simulated"; label: string; at: number };

/** Thrown when a transaction is confirmed on-chain but the backend did not accept/verify it. */
export class BackendVerificationError extends Error {
  readonly signature: string;
  constructor(signature: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "BackendVerificationError";
    this.signature = signature;
  }
}

/** Outcome after the wallet → confirm → backend-verify flow returned a signature. */
export function confirmedOutcome(label: string, signature: string, at: number): TxOutcome {
  if (!looksLikeTxSignature(signature)) {
    // Never present something that is not a transaction signature as on-chain proof.
    return { status: "failed", label, message: "The wallet did not return a valid transaction signature.", at };
  }
  return { status: "confirmed", label, signature, at };
}

/** Outcome for an action that threw. Only a BackendVerificationError carries a (real) signature. */
export function failedOutcome(label: string, error: unknown, message: string, at: number): TxOutcome {
  if (error instanceof BackendVerificationError && looksLikeTxSignature(error.signature)) {
    return { status: "unverified", label, signature: error.signature, message, at };
  }
  return { status: "failed", label, message, at };
}

/** The signature to show/copy/link, or null when the outcome must not show one. */
export function proofSignature(outcome: TxOutcome | null): string | null {
  if (!outcome) return null;
  return outcome.status === "confirmed" || outcome.status === "unverified" ? outcome.signature : null;
}

/** True only for a confirmed AND backend-verified transaction. */
export function isSuccessfulTransaction(outcome: TxOutcome | null): boolean {
  return outcome?.status === "confirmed";
}
