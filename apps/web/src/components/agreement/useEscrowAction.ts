"use client";

import { useCallback, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { api, errorMessage, type Agreement } from "@/lib/api";
import { runDevnetAction, type ChainAction } from "@/lib/chain";

export interface ActionResult {
  label: string;
  signature: string | null; // null for simulated actions
  simulated: boolean;
  at: number;
}

/**
 * Runs an escrow action. Simulated agreements go to POST /simulate (no transactions, no
 * signatures). Devnet agreements are signed by the wallet, confirmed on-chain and then
 * verified by the backend. The new agreement state is applied only after that succeeds.
 */
export function useEscrowAction(agreement: Agreement, token: string, onUpdated: (a: Agreement) => void) {
  const { connection } = useConnection();
  const wallet = useWallet();
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<ActionResult[]>([]);

  const run = useCallback(
    async (
      label: string,
      chain: ChainAction,
      sim: { milestone_index?: number; submission_id?: string; rejection_id?: string } = {},
    ) => {
      setPending(label);
      setError(null);
      try {
        if (agreement.execution_mode === "simulated") {
          const updated = await api.simulate(token, agreement.id, { action: chain.kind, ...sim });
          onUpdated(updated);
          setResults((r) => [{ label, signature: null, simulated: true, at: Date.now() }, ...r]);
        } else {
          const { signature, agreement: updated } = await runDevnetAction(
            connection,
            wallet,
            token,
            agreement.id,
            chain,
          );
          onUpdated(updated);
          setResults((r) => [{ label, signature, simulated: false, at: Date.now() }, ...r]);
        }
        return true;
      } catch (e) {
        setError(`${label} failed: ${errorMessage(e)}`);
        return false;
      } finally {
        setPending(null);
      }
    },
    [agreement.execution_mode, agreement.id, connection, wallet, token, onUpdated],
  );

  return { run, pending, error, setError, results };
}
