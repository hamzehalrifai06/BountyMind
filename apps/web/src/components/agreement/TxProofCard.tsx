"use client";

import { useEffect, useState } from "react";
import { CLUSTER, explorerTxUrl } from "@/lib/config";
import { proofSignature, shortSignature, type TxOutcome } from "@/lib/txProof";
import { Badge, Spinner } from "../ui";

/** Copy the FULL signature. Falls back to selecting it in a read-only field if the clipboard is blocked. */
function CopyButton({ value }: { value: string }) {
  const [state, setState] = useState<"idle" | "copied" | "manual">("idle");
  useEffect(() => {
    if (state !== "copied") return;
    const t = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(t);
  }, [state]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setState("copied");
    } catch {
      setState("manual");
    }
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={() => void copy()}
        className="rounded-md border border-slate-300 bg-white px-2 py-0.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
        aria-label="Copy full transaction signature"
      >
        {state === "copied" ? "Copied ✓" : "Copy signature"}
      </button>
      {state === "manual" && (
        <input
          readOnly
          value={value}
          onFocus={(e) => e.currentTarget.select()}
          autoFocus
          aria-label="Full transaction signature"
          className="w-full rounded border border-slate-300 bg-white px-1 py-0.5 font-mono text-[11px]"
        />
      )}
    </span>
  );
}

/** Signature + copy + Explorer link for a real, recorded transaction signature. */
export function TxSignature({ signature }: { signature: string }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-800" title={signature}>
        {shortSignature(signature)}
      </code>
      <CopyButton value={signature} />
      <a
        href={explorerTxUrl(signature)}
        target="_blank"
        rel="noopener noreferrer nofollow"
        className="text-xs font-medium text-sky-700 underline decoration-sky-300 underline-offset-2 hover:text-sky-900"
      >
        View on Solana Explorer ↗
      </a>
    </span>
  );
}

const SHELL = "fixed bottom-4 right-4 z-40 w-[min(26rem,calc(100vw-2rem))] rounded-xl border p-4 text-sm shadow-lg";

/**
 * Proof card for the latest escrow action. Shows a signature ONLY for a transaction that was
 * confirmed on-chain (and, for the success state, verified by the backend). Wallet message
 * signatures never reach this component.
 */
export function TxProofCard({ outcome, onDismiss }: { outcome: TxOutcome | null; onDismiss: () => void }) {
  if (!outcome) return null;
  const signature = proofSignature(outcome);
  const close = (
    <button type="button" onClick={onDismiss} aria-label="Dismiss" className="ml-auto text-slate-400 hover:text-slate-700">
      ✕
    </button>
  );

  if (outcome.status === "pending") {
    return (
      <div role="status" aria-live="polite" className={`${SHELL} border-sky-200 bg-sky-50 text-sky-900`} data-tx-status="pending">
        <div className="flex items-center gap-2 font-semibold">
          <Spinner /> {outcome.label}…
        </div>
        <p className="mt-1 text-xs">Waiting for the wallet signature and network confirmation. Nothing is confirmed yet.</p>
      </div>
    );
  }

  if (outcome.status === "simulated") {
    return (
      <div role="status" aria-live="polite" className={`${SHELL} border-amber-300 bg-amber-50 text-amber-950`} data-tx-status="simulated">
        <div className="flex items-start gap-2">
          <span className="font-semibold">✓ {outcome.label} — done (simulated)</span>
          {close}
        </div>
        <p className="mt-1 text-xs">Simulated agreement: no Solana transaction was created, so there is no signature.</p>
      </div>
    );
  }

  if (outcome.status === "failed") {
    return (
      <div role="alert" className={`${SHELL} border-rose-200 bg-rose-50 text-rose-900`} data-tx-status="failed">
        <div className="flex items-start gap-2">
          <span className="font-semibold">✕ {outcome.label} — not confirmed</span>
          {close}
        </div>
        <p className="mt-1 break-words text-xs">{outcome.message}</p>
      </div>
    );
  }

  if (outcome.status === "unverified" && signature) {
    return (
      <div role="alert" className={`${SHELL} border-amber-300 bg-amber-50 text-amber-950`} data-tx-status="unverified">
        <div className="flex items-start gap-2">
          <span className="font-semibold">⚠ {outcome.label} — confirmed on-chain, not verified by BountyMind</span>
          {close}
        </div>
        <p className="mt-1 break-words text-xs">{outcome.message} Use “Re-read chain” to sync, or check the transaction on Explorer.</p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Badge tone="blue">{CLUSTER.label}</Badge>
          <TxSignature signature={signature} />
        </div>
      </div>
    );
  }

  if (outcome.status === "confirmed" && signature) {
    return (
      <div role="status" aria-live="polite" className={`${SHELL} border-emerald-300 bg-white text-slate-900`} data-tx-status="confirmed">
        <div className="flex items-start gap-2">
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-emerald-600 text-xs font-bold text-white">✓</span>
          <div>
            <div className="font-semibold text-emerald-800">On-chain transaction confirmed</div>
            <div className="text-xs text-slate-600">{outcome.label} · confirmed and verified by BountyMind</div>
          </div>
          {close}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Badge tone="blue">{CLUSTER.label}</Badge>
          <TxSignature signature={signature} />
        </div>
      </div>
    );
  }

  return null;
}
