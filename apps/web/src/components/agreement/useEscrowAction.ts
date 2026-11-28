"use client";

import { useCallback, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { api, errorMessage, type Agreement } from "@/lib/api";
import { runDevnetAction, type ChainAction } from "@/lib/chain";
import { BackendVerificationError, confirmedOutcome, failedOutcome, type TxOutcome } from "@/lib/txProof";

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
 *
 * `outcome` drives the on-chain proof card: it becomes "confirmed" (with the real signature)
 * only after confirmation AND backend verification; pending/failed states never carry one.
 */
export function useEscrowAction(agreement: Agreement, token: string, onUpdated: (a: Agreement) => void) {
  const { connection } = useConnection();
  const wallet = useWallet();
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<ActionResult[]>([]);
  const [outcome, setOutcome] = useState<TxOutcome | null>(null);

  const run = useCallback(
    async (
      label: string,
      chain: ChainAction,
      sim: { milestone_index?: number; submission_id?: string; rejection_id?: string } = {},
    ) => {
      setPending(label);
      setError(null);
      setOutcome({ status: "pending", label });
      try {
        if (agreement.execution_mode === "simulated") {
          const updated = await api.simulate(token, agreement.id, { action: chain.kind, ...sim });
          onUpdated(updated);
          setResults((r) => [{ label, signature: null, simulated: true, at: Date.now() }, ...r]);
          setOutcome({ status: "simulated", label, at: Date.now() });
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
          setOutcome(confirmedOutcome(label, signature, Date.now()));
        }
        return true;
      } catch (e) {
        let message = errorMessage(e instanceof BackendVerificationError ? e.cause : e);
        if (e instanceof BackendVerificationError) {
          // Confirmed on-chain but not recorded: re-read the escrow so the recorded state (which
          // drives every action button) does not stay behind the chain. The backend re-validates
          // the account itself; this never marks the transaction as verified.
          try {
            onUpdated(await api.sync(token, agreement.id));
            message += " The escrow state was re-read from the chain.";
          } catch {
            message += " Use “Re-read chain” once the backend is available to update the escrow state.";
          }
        }
        setError(`${label} failed: ${message}`);
        setOutcome(failedOutcome(label, e, message, Date.now()));
        return false;
      } finally {
        setPending(null);
      }
    },
    [agreement.execution_mode, agreement.id, connection, wallet, token, onUpdated],
  );

  const dismissOutcome = useCallback(() => setOutcome(null), []);

  return { run, pending, error, setError, results, outcome, dismissOutcome };
}
