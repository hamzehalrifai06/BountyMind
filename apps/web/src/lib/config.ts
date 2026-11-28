/**
 * Public frontend configuration (NEXT_PUBLIC_* only; never secrets).
 * See apps/web/.env.example.
 */
import { PublicKey } from "@solana/web3.js";
import { clusterFromRpcUrl, explorerAddressUrlFor, explorerTxUrlFor } from "./txProof";

export const API_URL = (process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000").replace(/\/+$/, "");
export const SOLANA_RPC_URL = process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";

function parseKey(value: string | undefined): PublicKey | null {
  if (!value) return null;
  try {
    return new PublicKey(value);
  } catch {
    return null;
  }
}

export const PROGRAM_ID = parseKey(process.env.NEXT_PUBLIC_PROGRAM_ID);
export const TOKEN_MINT = parseKey(process.env.NEXT_PUBLIC_TOKEN_MINT);

/** Why devnet actions are unavailable, or null when the frontend is configured for them. */
export function devnetConfigProblem(): string | null {
  if (!PROGRAM_ID) return "NEXT_PUBLIC_PROGRAM_ID is not set to a valid program id; devnet actions are disabled.";
  if (!TOKEN_MINT) return "NEXT_PUBLIC_TOKEN_MINT is not set to a valid mint; devnet actions are disabled.";
  return null;
}

/** Explorer cluster derived from the configured RPC URL (Devnet for BountyMind's deployment). */
export const CLUSTER = clusterFromRpcUrl(SOLANA_RPC_URL);

export const explorerTxUrl = (signature: string) => explorerTxUrlFor(signature, CLUSTER);
export const explorerAddressUrl = (address: string) => explorerAddressUrlFor(address, CLUSTER);
