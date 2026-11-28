"use client";

/**
 * On-chain integrity (R2-a) and funded-but-unrecorded recovery (R1) for Devnet agreements.
 * All decisions live in lib/integrity.ts; this file only reads the account and renders.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { Connection } from "@solana/web3.js";
import { Badge, Button, Notice, Spinner, formatTime } from "../ui";
import { escrowRefs } from "@/lib/chain";
import { decodeEscrow, escrowAddresses } from "@/lib/program";
import type { AgreementDocument } from "@/lib/agreement";
import {
  compareAgreementWithEscrow,
  readEscrowAccount,
  type EscrowRead,
  type IntegrityResult,
} from "@/lib/integrity";

export type ProbeState =
  | { phase: "idle" }
  | { phase: "checking"; previous: ProbeResult | null }
  | ProbeResult;

export interface ProbeResult {
  phase: "done";
  read: EscrowRead;
  at: number;
}

/** Read this agreement's escrow PDA straight from the chain (never via the backend). */
export function useEscrowProbe(
  connection: Connection,
  doc: AgreementDocument,
  docKey: string,
  enabled: boolean,
  refreshKey: string,
) {
  const [state, setState] = useState<ProbeState>({ phase: "idle" });
  // The agreement is re-fetched every 15 s (new object each time); only re-read the chain when
  // the version (docKey) or the recorded state (refreshKey) actually changes.
  const docRef = useRef(doc);
  useEffect(() => {
    docRef.current = doc;
  }, [doc]);

  const probe = useCallback(async () => {
    if (!enabled) return;
    setState((s) => ({ phase: "checking", previous: s.phase === "done" ? s : s.phase === "checking" ? s.previous : null }));
    let read: EscrowRead;
    try {
      const refs = escrowRefs(docRef.current);
      const { escrow } = escrowAddresses(refs);
      read = await readEscrowAccount(async () => {
        const info = await connection.getAccountInfo(escrow, "confirmed");
        return info ? { owner: info.owner.toBase58(), data: new Uint8Array(info.data) } : null;
      }, refs.programId.toBase58(), decodeEscrow);
    } catch (e) {
      // escrowRefs refuses a mint other than the configured one: a definite problem, not RPC.
      read = { kind: "invalid", reason: e instanceof Error ? e.message : String(e) };
    }
    setState({ phase: "done", read, at: Math.floor(Date.now() / 1000) });
    // docKey: re-create the probe (and re-read the chain) when the displayed version changes.
  }, [connection, enabled, docKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- read the chain when the agreement changes
    void probe();
  }, [probe, refreshKey]);

  const latest: ProbeResult | null = state.phase === "done" ? state : state.phase === "checking" ? state.previous : null;
  return { latest, checking: state.phase === "checking", probe };
}

export function integrityFrom(
  latest: ProbeResult | null,
  doc: AgreementDocument,
  storedHash: string,
  localHash: string | null | undefined,
  expectedMint: string | null,
): IntegrityResult | null {
  if (!latest) return null;
  return compareAgreementWithEscrow({ doc, storedHash, localHash, read: latest.read, expectedMint });
}

export function IntegrityPanel({
  result,
  checking,
  checkedAt,
  onRecheck,
}: {
  result: IntegrityResult | null;
  checking: boolean;
  checkedAt: number | null;
  onRecheck: () => void;
}) {
  const [open, setOpen] = useState(false);
  const status = result?.status ?? null;
  const tone = status === "verified" ? "green" : status === "mismatch" ? "red" : "amber";
  const title =
    status === "verified"
      ? "Verified — the agreement shown matches the on-chain escrow"
      : status === "mismatch"
        ? "MISMATCH — the agreement shown does not match the on-chain escrow"
        : status === "unavailable"
          ? "Unverified — the on-chain check could not be completed"
          : "Checking the agreement against the on-chain escrow…";
  const border =
    status === "verified"
      ? "border-emerald-200 bg-emerald-50"
      : status === "mismatch"
        ? "border-rose-300 bg-rose-50"
        : "border-amber-200 bg-amber-50";

  return (
    <section className={`rounded-2xl border p-4 text-sm ${border}`} aria-live="polite" data-integrity={status ?? "pending"}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={tone}>
            {status === "verified" ? "✓ Verified on-chain" : status === "mismatch" ? "✗ Mismatch" : status === "unavailable" ? "! Unverified" : "Checking"}
          </Badge>
          <span className="font-medium text-slate-900">{title}</span>
        </div>
        <Button variant="secondary" onClick={onRecheck} disabled={checking}>
          {checking ? (
            <>
              <Spinner /> Checking…
            </>
          ) : (
            "Re-check on-chain"
          )}
        </Button>
      </div>
      {result?.reason && <p className="mt-2 text-slate-700">{result.reason}</p>}
      {status === "mismatch" && (
        <p className="mt-2 font-medium text-rose-800">
          Escrow actions are blocked on this page until the mismatch is resolved. Do not rely on the terms shown above.
        </p>
      )}
      {status === "unavailable" && (
        <p className="mt-2 text-amber-900">Integrity is currently unverified. Escrow actions stay disabled until the check succeeds.</p>
      )}
      {checkedAt && <p className="mt-1 text-xs text-slate-500">Last on-chain read: {formatTime(checkedAt)} (read directly from Solana Devnet, not from the BountyMind server)</p>}
      {result && result.checks.length > 0 && (
        <div className="mt-2">
          <button type="button" className="text-xs font-medium text-slate-600 underline" onClick={() => setOpen((o) => !o)}>
            {open ? "Hide" : "Show"} {result.checks.length} individual checks
          </button>
          {open && (
            <ul className="mt-2 space-y-1">
              {result.checks.map((c, i) => (
                <li key={i} className={c.ok ? "text-emerald-800" : "text-rose-800"}>
                  {c.ok ? "✓" : "✗"} {c.label}
                  {!c.ok && c.detail && <span className="ml-1 text-xs text-slate-500">({c.detail})</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

/** Shown when the chain holds an escrow for this agreement that the backend has not recorded. */
export function RecoveryNotice({
  read,
  busy,
  onRecover,
}: {
  read: EscrowRead;
  busy: boolean;
  onRecover: () => void;
}) {
  if (read.kind === "found") {
    return (
      <Notice tone="warn">
        <div className="space-y-2">
          <p>
            <strong>Funding found on-chain but not yet recorded.</strong> An escrow for this agreement (version{" "}
            {read.escrow.version}) already exists on Solana Devnet. The agreement can no longer be changed or re-approved.
          </p>
          <p>
            Record it to continue. BountyMind only records it if the escrow matches a version both of you approved — it never
            guesses.
          </p>
          <Button variant="accent" onClick={onRecover} disabled={busy}>
            {busy ? "Recording…" : "Record on-chain funding"}
          </Button>
        </div>
      </Notice>
    );
  }
  // "missing", "unavailable" and "invalid" (e.g. lamports sent to the address, which creates a
  // system-owned account) are not funding: the backend ignores them as well.
  return null;
}
