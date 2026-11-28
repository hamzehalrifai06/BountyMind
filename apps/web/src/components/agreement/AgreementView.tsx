"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import bs58 from "bs58";
import SignInGate from "../SignInGate";
import {
  Badge,
  Button,
  ErrorBox,
  Loading,
  Mono,
  Notice,
  Panel,
  SafeLink,
  SimulationBanner,
  Spinner,
  Unavailable,
  formatDuration,
  formatTime,
  shortKey,
  useConfirm,
  useNow,
} from "../ui";
import DocumentView from "./DocumentView";
import DocumentEditor, { normalizeDocument } from "./DocumentEditor";
import IssuesPanel from "./IssuesPanel";
import MilestoneCard from "./MilestoneCard";
import { acceptChecks, type Check } from "./acceptChecks";
import { useEscrowAction } from "./useEscrowAction";
import { TxProofCard, TxSignature } from "./TxProofCard";
import { IntegrityPanel, RecoveryNotice, integrityFrom, useEscrowProbe } from "./IntegrityPanel";
import { ApiError, api, approvalMessage, errorMessage, type Agreement, type AgreementVersion, type Issue } from "@/lib/api";
import { DEMO_MODE_LABEL, TOKEN_LABEL, formatAmount, type AgreementDocument } from "@/lib/agreement";
import { hashDocument } from "@/lib/canonical";
import { TOKEN_MINT, devnetConfigProblem, explorerAddressUrl } from "@/lib/config";
import { fetchOnChainEscrow } from "@/lib/chain";
import { useAuth } from "@/lib/auth";
import { STAGES, nextStep, stageIndex } from "@/lib/progress";
import type { OnChainEscrow } from "@/lib/program";
import { checkSigningWallet, describeIntegrityError, escrowGate, mirrorBehindChain } from "@/lib/integrity";

/** API errors with a known integrity/recovery code get a plain-language explanation. */
function explain(e: unknown): string {
  const text = e instanceof ApiError ? describeIntegrityError(e.code) : null;
  return text ? `${text} (${(e as ApiError).code})` : errorMessage(e);
}

export default function AgreementView() {
  const params = useParams<{ id: string }>();
  const id = Array.isArray(params.id) ? params.id[0] : params.id;
  return <SignInGate>{({ wallet, token }) => <Loaded id={id} wallet={wallet} token={token} />}</SignInGate>;
}

/** Local hash check of every version: recompute the canonical bytes and SHA-256 in the browser. */
function useLocalHashes(versions: AgreementVersion[]) {
  const [result, setResult] = useState<Record<number, { hash: string; canonicalMatches: boolean } | { error: string }>>({});
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const out: typeof result = {};
      for (const v of versions) {
        try {
          const { canonical, hash } = await hashDocument(v.document);
          out[v.version] = { hash, canonicalMatches: new TextDecoder().decode(canonical) === v.canonical };
        } catch (e) {
          out[v.version] = { error: errorMessage(e) };
        }
      }
      if (!cancelled) setResult(out);
    })();
    return () => {
      cancelled = true;
    };
  }, [versions]);
  return result;
}

function Loaded({ id, wallet, token }: { id: string; wallet: string; token: string }) {
  const [agreement, setAgreement] = useState<Agreement | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setAgreement(await api.getAgreement(token, id));
      setLoadError(null);
    } catch (e) {
      setLoadError(errorMessage(e));
    }
  }, [id, token]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial load
    void load();
    const t = setInterval(() => void load(), 15000);
    return () => clearInterval(t);
  }, [load]);

  if (loadError && !agreement)
    return (
      <div className="space-y-3">
        <ErrorBox error={loadError} />
        <Link href="/app" className="text-sm text-slate-600 underline">Back to agreements</Link>
      </div>
    );
  if (!agreement) return <Loading>Loading agreement…</Loading>;
  return <Detail agreement={agreement} setAgreement={setAgreement} wallet={wallet} token={token} reload={load} />;
}

function StageTracker({ agreement }: { agreement: Agreement }) {
  const stage = stageIndex(agreement);
  if (stage < 0) {
    return <Notice tone="info">This agreement was cancelled before acceptance and the deposit was refunded.</Notice>;
  }
  return (
    <ol className="grid grid-cols-5 gap-1 sm:gap-2" aria-label="Agreement progress">
      {STAGES.map((s, i) => {
        const done = i < stage || stage === 4;
        const current = i === stage && stage !== 4;
        return (
          <li key={s} aria-current={current ? "step" : undefined} className="min-w-0">
            <div
              className={`h-1.5 rounded-full ${
                done ? "bg-emerald-500" : current ? "bg-slate-900" : "bg-slate-200"
              }`}
            />
            <div
              className={`mt-1.5 truncate text-[11px] font-medium sm:text-xs ${
                current ? "text-slate-900" : done ? "text-emerald-700" : "text-slate-400"
              }`}
            >
              {done && "✓ "}
              {s}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function NextStepCard({ urgent, title, children }: { urgent: boolean; title: string; children?: ReactNode }) {
  return (
    <section
      className={`rounded-2xl border p-5 shadow-sm ${
        urgent ? "border-amber-300 bg-white ring-1 ring-amber-200" : "border-slate-200 bg-white"
      }`}
    >
      <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide">
        <span className={`h-2 w-2 rounded-full ${urgent ? "bg-amber-500" : "bg-slate-300"}`} aria-hidden />
        <span className={urgent ? "text-amber-800" : "text-slate-500"}>{urgent ? "Your next step" : "Status"}</span>
      </div>
      <h2 className="mt-1 text-lg font-semibold tracking-tight text-slate-900">{title}</h2>
      {children && <div className="mt-3 space-y-3 text-sm text-slate-700">{children}</div>}
    </section>
  );
}

function Detail({
  agreement,
  setAgreement,
  wallet,
  token,
  reload,
}: {
  agreement: Agreement;
  setAgreement: (a: Agreement) => void;
  wallet: string;
  token: string;
  reload: () => Promise<void>;
}) {
  const { signMessage, publicKey } = useWallet();
  const { demoRole } = useAuth();
  const { connection } = useConnection();
  const now = useNow();
  const { confirm, dialog } = useConfirm();
  const role: "client" | "freelancer" | null =
    wallet === agreement.client_wallet ? "client" : wallet === agreement.freelancer_wallet ? "freelancer" : null;
  const simulated = agreement.execution_mode === "simulated";
  const devnetProblem = simulated ? null : devnetConfigProblem();

  const current = agreement.versions.find((v) => v.version === agreement.current_version)!;
  const activeVersion =
    agreement.versions.find((v) => v.version === (agreement.funded_version ?? agreement.current_version)) ?? current;
  const doc = activeVersion.document;
  const localHashes = useLocalHashes(agreement.versions);
  const localActive = localHashes[activeVersion.version];
  const localHash = localActive && "hash" in localActive && localActive.hash === activeVersion.hash && localActive.canonicalMatches
    ? localActive.hash
    : null;
  // For the on-chain integrity check: undefined = still computing, null = computed but it does not
  // reproduce the stored hash/canonical bytes (a definite mismatch).
  const localHashState: string | null | undefined = !localActive ? undefined : localHash;

  const { run, pending, error, outcome, dismissOutcome } = useEscrowAction(agreement, token, setAgreement);
  const [busy, setBusy] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [editing, setEditing] = useState<AgreementDocument | null>(null);
  const [issues, setIssues] = useState<Issue[] | null>(null);
  const [fresh, setFresh] = useState<OnChainEscrow | null>(null);
  const [freshChecked, setFreshChecked] = useState(false);

  const escrow = agreement.escrow;

  /* ---------- on-chain integrity (R2-a) and unrecorded-funding detection (R1) ---------- */
  const fundedOnRecord = agreement.funded_version !== null;
  const probe = useEscrowProbe(
    connection,
    doc,
    activeVersion.hash,
    !simulated && !devnetProblem,
    `${agreement.funded_version}|${agreement.status}|${escrow?.synced_at ?? ""}|${agreement.transactions.length}`,
  );
  const integrity = fundedOnRecord
    ? integrityFrom(probe.latest, doc, activeVersion.hash, localHashState, TOKEN_MINT?.toBase58() ?? null)
    : null;
  const party = simulated ? { ok: true } : checkSigningWallet(doc, role, wallet, publicKey?.toBase58() ?? null);
  // Devnet escrow actions need a verified agreement AND the right signing wallet (lib/integrity.ts).
  const { unrecordedOnchain, chainActionsAllowed: chainGateOk } = escrowGate({
    simulated,
    fundedOnRecord,
    integrityStatus: integrity?.status ?? null,
    read: probe.latest?.read ?? null,
    partyOk: party.ok,
  });

  // A confirmed transaction the backend never recorded leaves the stored state behind the chain;
  // action buttons follow the stored state, so offer a re-sync instead of hiding actions silently.
  const chainAhead = !simulated && fundedOnRecord && mirrorBehindChain(escrow, probe.latest?.read ?? null);
  const escrowActive = escrow?.status === "Active";
  const myApproval = role ? current.approvals[role] : false;
  const other = role === "client" ? "freelancer" : "client";
  const total = `${formatAmount(doc.total_amount)} BMT`;
  const simNote = simulated ? "Simulated — no real tokens move and no transaction is created." : undefined;

  async function approve() {
    if (!demoRole && !signMessage) return setPanelError("This wallet cannot sign messages.");
    if (!localHashes[current.version] || !("hash" in localHashes[current.version])) return;
    const lh = localHashes[current.version] as { hash: string; canonicalMatches: boolean };
    if (lh.hash !== current.hash || !lh.canonicalMatches) {
      return setPanelError("The locally computed hash does not match the server's hash. Approval refused.");
    }
    const ok = await confirm({
      title: `Approve version ${current.version}?`,
      body: (
        <>
          <p>
            You agree to the exact terms shown below: {current.document.milestones.length} milestone(s), total{" "}
            <strong>{formatAmount(current.document.total_amount)} BMT</strong>.
          </p>
          <p>
            {demoRole
              ? "Demo identities have no keys, so this approval is recorded without a signature (LOCAL-DEMO-UNSIGNED)."
              : "Your wallet will ask you to sign an approval message. It costs nothing and moves no funds."}
          </p>
          <p className="text-xs text-slate-500">If either side proposes changes later, a new version needs both approvals again.</p>
        </>
      ),
      confirmLabel: demoRole ? `Approve v${current.version}` : `Sign and approve v${current.version}`,
      tone: "accent",
    });
    if (!ok) return;
    setBusy("approve");
    setPanelError(null);
    try {
      if (demoRole) {
        // LOCAL DEMO: placeholder identities have no keys; the backend records an unsigned approval.
        setAgreement(await api.approve(token, agreement.id, current.version, lh.hash, "LOCAL-DEMO-UNSIGNED"));
      } else {
        const msg = approvalMessage(agreement.id, current.version, lh.hash);
        const sig = await signMessage!(new TextEncoder().encode(msg));
        setAgreement(await api.approve(token, agreement.id, current.version, lh.hash, bs58.encode(sig)));
      }
    } catch (e) {
      setPanelError(explain(e));
    } finally {
      setBusy(null);
    }
  }

  async function fund() {
    const ok = await confirm({
      title: `Deposit ${total} into escrow?`,
      body: (
        <>
          <p>
            The full amount for all {doc.milestones.length} milestone(s) is locked in an escrow tied to this agreement
            version. Nobody — including BountyMind — can move it outside the agreement&rsquo;s rules.
          </p>
          <ul className="list-disc space-y-1 pl-5 text-xs text-slate-600">
            <li>Until the freelancer accepts, you can cancel for a full refund.</li>
            <li>Each milestone is paid when you approve it, or if you don&rsquo;t review it within {formatDuration(doc.review_window_secs)}.</li>
            <li>An unsubmitted milestone can be reclaimed after its deadline plus {formatDuration(doc.grace_period_secs)}.</li>
          </ul>
          {!simulated && <p>Your wallet will ask you to sign a Devnet transaction using the test token ({TOKEN_LABEL}).</p>}
        </>
      ),
      confirmLabel: simulated ? "Fund escrow (simulated)" : "Fund escrow on Devnet",
      tone: "accent",
      note: simNote,
    });
    if (!ok) return;
    await run("Fund escrow", { kind: "create_and_fund", doc: current.document, hash: localHash! });
  }

  async function accept() {
    const ok = await confirm({
      title: `Accept agreement v${doc.version}?`,
      body: (
        <>
          <p>
            You commit to delivering {doc.milestones.length} milestone(s) for <strong>{total}</strong>, held in escrow.
          </p>
          <p>After acceptance the client can no longer cancel, and the milestone deadlines apply.</p>
          {!simulated && <p>Your wallet will ask you to sign a Devnet transaction.</p>}
        </>
      ),
      confirmLabel: "Accept agreement",
      tone: "accent",
      note: simNote,
    });
    if (!ok) return;
    await run("Accept agreement", { kind: "accept_agreement", doc, hash: localHash!, version: doc.version });
  }

  async function cancel() {
    const ok = await confirm({
      title: "Cancel and refund the deposit?",
      body: (
        <p>
          The escrow closes and the full <strong>{total}</strong> returns to you. The freelancer can no longer accept this
          agreement. This cannot be undone.
        </p>
      ),
      confirmLabel: "Cancel and refund",
      tone: "danger",
      note: simNote,
    });
    if (!ok) return;
    await run("Cancel escrow", { kind: "cancel_before_accept", doc });
  }

  async function proposeVersion() {
    if (!editing) return;
    setBusy("version");
    setPanelError(null);
    try {
      const next = normalizeDocument({ ...editing, version: agreement.current_version + 1 });
      setAgreement(await api.proposeVersion(token, agreement.id, next));
      setEditing(null);
      setIssues(null);
    } catch (e) {
      setPanelError(explain(e));
      void probe.probe();
    } finally {
      setBusy(null);
    }
  }

  async function check(d: AgreementDocument) {
    setBusy("check");
    setPanelError(null);
    try {
      setIssues((await api.check(token, normalizeDocument(d))).issues);
    } catch (e) {
      setPanelError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function readChain() {
    setBusy("chain");
    setPanelError(null);
    try {
      setFresh(await fetchOnChainEscrow(connection, doc));
      setFreshChecked(true);
    } catch (e) {
      setPanelError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function sync() {
    setBusy("sync");
    setPanelError(null);
    try {
      setAgreement(await api.sync(token, agreement.id));
    } catch (e) {
      setPanelError(explain(e));
    } finally {
      setBusy(null);
      void probe.probe();
    }
  }

  async function recoverFunding() {
    setBusy("recover");
    setPanelError(null);
    try {
      // The backend reads the escrow itself and binds it only to a version both parties approved.
      setAgreement(await api.sync(token, agreement.id));
    } catch (e) {
      setPanelError(explain(e));
    } finally {
      setBusy(null);
    }
  }

  const checks: Check[] = useMemo(
    () =>
      escrow?.status === "AwaitingAcceptance"
        ? acceptChecks(doc, localHash, escrow, fresh, !simulated, simulated ? null : (TOKEN_MINT?.toBase58() ?? null))
        : [],
    [escrow, doc, localHash, fresh, simulated],
  );
  const allChecksPass = checks.length > 0 && checks.every((c) => c.ok) && (simulated || freshChecked);

  const actionsDisabled = pending !== null || busy !== null || !!devnetProblem;
  const chainActionsDisabled = actionsDisabled || !chainGateOk;
  const step = nextStep(agreement, role, now);
  const urgent = step.bucket === "action";

  /* ---------- the "next step" card body, by stage ---------- */
  let nextBody: ReactNode = null;
  if (unrecordedOnchain) {
    nextBody = <p>An escrow for this agreement already exists on-chain. Record it (above) to continue.</p>;
  } else if (!escrow && agreement.status === "draft" && role) {
    nextBody = (
      <>
        <div className="flex flex-wrap gap-2">
          <Badge tone={current.approvals.client ? "green" : "slate"}>Client {current.approvals.client ? "approved ✓" : "not yet approved"}</Badge>
          <Badge tone={current.approvals.freelancer ? "green" : "slate"}>
            Freelancer {current.approvals.freelancer ? "approved ✓" : "not yet approved"}
          </Badge>
        </div>
        {!simulated && (
          <p className="text-xs text-slate-500">
            Approvals are <strong>wallet message signatures</strong> (off-chain, free) — not Solana transactions, so they
            have no Explorer link. On-chain transactions start with funding.
          </p>
        )}
        {myApproval ? (
          <p>You approved version {current.version}. Waiting for the {other} to approve the same version.</p>
        ) : (
          <>
            <p>
              Read the terms below. When both of you approve <strong>the same version</strong>, the client can fund the escrow.
              If something is unclear, propose changes instead — that creates a new version.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="accent" onClick={approve} disabled={busy !== null || !localHashes[current.version]}>
                {busy === "approve" ? (
                  <>
                    <Spinner /> {demoRole ? "Approving…" : "Waiting for signature…"}
                  </>
                ) : (
                  `Approve version ${current.version}`
                )}
              </Button>
              {!editing && (
                <Button variant="secondary" onClick={() => setEditing(structuredClone(current.document))} disabled={busy !== null}>
                  Propose changes
                </Button>
              )}
            </div>
            {!localHashes[current.version] && <Unavailable>Verifying the agreement fingerprint in your browser…</Unavailable>}
          </>
        )}
      </>
    );
  } else if (!escrow && agreement.status === "ready_to_fund") {
    nextBody =
      role === "client" ? (
        <>
          <p>
            Both parties approved version {current.version}. Funding deposits the <strong>full {total}</strong> up front into
            an escrow that only releases money according to this agreement:
          </p>
          <ul className="grid gap-2 sm:grid-cols-3">
            <li className="rounded-lg bg-slate-50 p-3 text-xs ring-1 ring-slate-200">
              <strong className="block text-slate-900">You approve</strong> a milestone → its amount goes to the freelancer.
            </li>
            <li className="rounded-lg bg-slate-50 p-3 text-xs ring-1 ring-slate-200">
              <strong className="block text-slate-900">You stay silent</strong> for {formatDuration(doc.review_window_secs)} →
              the freelancer can claim it.
            </li>
            <li className="rounded-lg bg-slate-50 p-3 text-xs ring-1 ring-slate-200">
              <strong className="block text-slate-900">Nothing submitted</strong> by deadline + {formatDuration(doc.grace_period_secs)} →
              you can reclaim it.
            </li>
          </ul>
          {!localHash && <Unavailable>Funding is disabled until the agreement fingerprint is verified in your browser.</Unavailable>}
          {devnetProblem && <Unavailable>Devnet is not configured in this app: {devnetProblem}</Unavailable>}
          <Button
            variant="accent"
            size="lg"
            onClick={fund}
            disabled={chainActionsDisabled || !localHash || activeVersion.version !== current.version}
          >
            {pending === "Fund escrow" ? "Funding…" : simulated ? `Fund ${total} (simulated)` : `Fund ${total} on Devnet`}
          </Button>
        </>
      ) : (
        <p>Both of you approved version {current.version}. The client now deposits the full {total} into escrow; you will then be asked to accept.</p>
      );
  } else if (escrow?.status === "AwaitingAcceptance") {
    nextBody =
      role === "freelancer" ? (
        <>
          <p>
            The client deposited <strong>{total}</strong>. Before accepting, BountyMind checks that the escrow matches the
            agreement below exactly.
          </p>
          {!simulated && (
            <Button variant="secondary" onClick={readChain} disabled={busy !== null}>
              {busy === "chain" ? "Reading chain…" : freshChecked ? "Re-read escrow from chain" : "Read escrow directly from chain"}
            </Button>
          )}
          <ul className="space-y-1 rounded-lg bg-slate-50 p-3 ring-1 ring-slate-200">
            {checks.map((c, i) => (
              <li key={i} className={c.ok ? "text-emerald-800" : "text-rose-800"}>
                {c.ok ? "✓" : "✗"} {c.label}
                {!c.ok && c.detail && <span className="ml-1 text-xs text-slate-500">({c.detail})</span>}
              </li>
            ))}
          </ul>
          {!simulated && !freshChecked && <Unavailable>Read the escrow from the chain to enable acceptance.</Unavailable>}
          {(simulated || freshChecked) && !allChecksPass &&<Unavailable>Acceptance is disabled because a check above failed.</Unavailable>}
          <Button variant="accent" size="lg" onClick={accept} disabled={chainActionsDisabled || !allChecksPass || !localHash}>
            {pending === "Accept agreement" ? "Accepting…" : `Accept agreement v${doc.version}`}
          </Button>
        </>
      ) : (
        <>
          <p>Your deposit of {total} is in escrow. Waiting for the freelancer to accept. Until then you can cancel for a full refund.</p>
          <Button variant="secondary" onClick={cancel} disabled={chainActionsDisabled}>
            {pending === "Cancel escrow" ? "Cancelling…" : "Cancel and refund"}
          </Button>
        </>
      );
  } else if (escrow?.status === "Active") {
    nextBody = <p>Work on the milestones below. Each milestone is paid separately.</p>;
  } else if (escrow?.status === "Completed") {
    nextBody = <p>Every milestone is paid or refunded{simulated ? " (simulated)" : ""}. Nothing more to do.</p>;
  }

  return (
    <div className="space-y-6">
      {dialog}
      {simulated && <SimulationBanner />}

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <Link href="/app" className="text-xs font-medium text-slate-500 hover:text-slate-800">← All agreements</Link>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">{doc.title}</h1>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
            {role ? (
              <Badge tone={role === "client" ? "navy" : "violet"}>{role === "client" ? "You are the client" : "You are the freelancer"}</Badge>
            ) : (
              <Badge>Viewer</Badge>
            )}
            {simulated ? <Badge tone="amber">Simulated — no real transactions</Badge> : <Badge tone="green">Solana Devnet</Badge>}
            {doc.timing_mode === "demo" && <Badge tone="amber">{DEMO_MODE_LABEL}</Badge>}
            <span className="text-slate-600">
              <strong className="text-slate-900">{total}</strong> · {doc.milestones.length} milestone(s) · with {other}{" "}
              {shortKey(role === "client" ? agreement.freelancer_wallet : agreement.client_wallet)}
            </span>
          </div>
        </div>
        <div className="flex gap-2">
          <Button variant="secondary" onClick={() => void reload()} disabled={busy !== null}>Refresh</Button>
          {!simulated && escrow && (
            <Button variant="secondary" onClick={sync} disabled={busy !== null}>
              {busy === "sync" ? "Syncing…" : "Re-read chain"}
            </Button>
          )}
        </div>
      </div>

      <StageTracker agreement={agreement} />

      {devnetProblem && <Notice tone="warn">{devnetProblem}</Notice>}
      {(agreement.recovery?.length ?? 0) > 0 && (
        <Notice tone="info">
          Restored after a local data loss on {formatTime(agreement.recovery![0].created_at)}. The agreement was verified
          against its on-chain escrow; both approvals were re-signed by the original wallets during recovery
          (re-confirmations, not the original approval records).
        </Notice>
      )}
      <ErrorBox error={panelError ?? error} />
      {pending && (
        <Notice tone="info">
          <span className="inline-flex items-center gap-2">
            <Spinner /> {pending}… waiting for {simulated ? "the simulator" : "wallet signature, confirmation and backend verification"}.
          </span>
        </Notice>
      )}
      {/* Fixed proof card: real signature + Explorer link only after confirmation and backend verification. */}
      <TxProofCard outcome={outcome} onDismiss={dismissOutcome} />

      {!simulated && fundedOnRecord && !devnetProblem && (
        <IntegrityPanel
          result={integrity}
          checking={probe.checking}
          checkedAt={probe.latest?.at ?? null}
          onRecheck={() => void probe.probe()}
        />
      )}
      {unrecordedOnchain && probe.latest && (
        <RecoveryNotice read={probe.latest.read} busy={busy === "recover"} onRecover={() => void recoverFunding()} />
      )}
      {chainAhead && (
        <Notice tone="warn">
          <span className="flex flex-wrap items-center justify-between gap-2">
            <span>
              The on-chain escrow has progressed beyond what BountyMind recorded (a confirmed transaction was not
              verified by the backend). Re-read the chain to update milestone actions.
            </span>
            <Button variant="secondary" onClick={sync} disabled={busy !== null}>
              {busy === "sync" ? "Syncing…" : "Re-read chain"}
            </Button>
          </span>
        </Notice>
      )}
      {!simulated && role && !party.ok && (fundedOnRecord || agreement.status === "ready_to_fund") && (
        <Notice tone="warn">{"message" in party ? party.message : null} Devnet escrow actions are disabled.</Notice>
      )}

      {escrow?.status !== "Cancelled" && (
        <NextStepCard urgent={urgent} title={step.text}>
          {nextBody}
        </NextStepCard>
      )}

      {/* ---- Milestone timeline ---- */}
      {escrow && escrow.status !== "Cancelled" && (
        <section className="space-y-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-lg font-semibold tracking-tight text-slate-900">Milestones</h2>
            <span className="text-xs text-slate-500">
              {escrow.vault_balance !== null
                ? `In escrow: ${formatAmount(escrow.vault_balance)} BMT`
                : simulated
                  ? "Simulated escrow — no real vault"
                  : ""}
            </span>
          </div>
          {role ? (
            <ol className="space-y-3">
              {escrow.milestones.map((ms, i) => (
                <MilestoneCard
                  key={ms.index}
                  agreement={agreement}
                  doc={doc}
                  ms={ms}
                  role={role}
                  token={token}
                  escrowActive={escrowActive && !devnetProblem && chainGateOk}
                  run={run}
                  pending={pending}
                  onAgreement={setAgreement}
                  isLast={i === escrow.milestones.length - 1}
                />
              ))}
            </ol>
          ) : null}
        </section>
      )}

      {/* ---- Off-chain agreement ---- */}
      <Panel
        kind="offchain"
        title={`Agreement terms · version ${activeVersion.version}${agreement.funded_version ? " (funded)" : ""}`}
        actions={
          !escrow && !unrecordedOnchain && role && !editing ? (
            <Button variant="secondary" onClick={() => setEditing(structuredClone(current.document))} disabled={busy !== null}>
              Propose changes
            </Button>
          ) : undefined
        }
      >
        <DocumentView doc={doc} />
      </Panel>

      {editing && !escrow && !unrecordedOnchain && (
        <>
          {issues && <IssuesPanel issues={issues} />}
          <Panel kind="offchain" title={`Propose version ${agreement.current_version + 1}`}>
            <Notice tone="info">
              Earlier versions stay unchanged. Both parties must approve the new version before funding.
            </Notice>
            <div className="mt-4">
              <DocumentEditor doc={editing} onChange={setEditing} allowFinancialEdits />
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              <Button onClick={proposeVersion} disabled={busy !== null}>
                {busy === "version" ? "Saving…" : "Save as new version"}
              </Button>
              <Button variant="secondary" onClick={() => check(editing)} disabled={busy !== null}>
                {busy === "check" ? "Checking…" : "Check for ambiguity"}
              </Button>
              <Button variant="ghost" onClick={() => { setEditing(null); setIssues(null); }}>Cancel</Button>
            </div>
          </Panel>
        </>
      )}

      {/* ---- Versions ---- */}
      <Panel kind="offchain" label="Version history" title="Versions and approvals">
        <div className="space-y-2 text-sm">
          {[...agreement.versions].reverse().map((v) => {
            const lh = localHashes[v.version];
            const ok = lh && "hash" in lh && lh.hash === v.hash && lh.canonicalMatches;
            return (
              <div key={v.version} className="rounded-lg border border-slate-200 p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold">v{v.version}</span>
                  {v.version === agreement.current_version && <Badge tone="blue">current</Badge>}
                  {v.version === agreement.funded_version && <Badge tone="green">funded</Badge>}
                  <Badge tone={v.approvals.client ? "green" : "slate"}>client {v.approvals.client ? "approved" : "pending"}</Badge>
                  <Badge tone={v.approvals.freelancer ? "green" : "slate"}>freelancer {v.approvals.freelancer ? "approved" : "pending"}</Badge>
                  {!lh ? (
                    <Badge>checking fingerprint…</Badge>
                  ) : ok ? (
                    <Badge tone="green">fingerprint verified in browser</Badge>
                  ) : (
                    <Badge tone="red">FINGERPRINT MISMATCH</Badge>
                  )}
                </div>
                <div className="mt-1 text-xs text-slate-500">
                  by {shortKey(v.created_by)} · {formatTime(v.created_at)}
                </div>
              </div>
            );
          })}
        </div>
      </Panel>

      {/* ---- Technical details (hashes, accounts, transactions) ---- */}
      <details className="group rounded-2xl border border-slate-200 bg-white shadow-sm">
        <summary className="cursor-pointer list-none px-5 py-4 text-sm font-medium text-slate-700 hover:text-slate-900">
          <span className="text-slate-400 group-open:hidden">▸ </span>
          <span className="hidden text-slate-400 group-open:inline">▾ </span>
          Technical details — agreement fingerprint, escrow accounts and {simulated ? "simulated actions" : "transactions"}
        </summary>
        <div className="space-y-5 border-t border-slate-100 px-5 py-4 text-sm">
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <div className="text-xs text-slate-500">Agreement fingerprint (SHA-256 of v{activeVersion.version})</div>
              <Mono>{activeVersion.hash}</Mono>
            </div>
            {escrow && (
              <>
                <div>
                  <div className="text-xs text-slate-500">Escrow status · bound version</div>
                  <div>
                    {escrow.status} · v{escrow.version} · <Mono>{escrow.agreement_hash.slice(0, 16)}…</Mono>
                  </div>
                </div>
                <div>
                  <div className="text-xs text-slate-500">Vault balance</div>
                  <div>{escrow.vault_balance !== null ? `${formatAmount(escrow.vault_balance)} BMT` : simulated ? "simulated (no vault)" : "—"}</div>
                </div>
                <div>
                  <div className="text-xs text-slate-500">{simulated ? "Simulator state at" : "Last synced from chain"}</div>
                  <div>{formatTime(escrow.synced_at)}</div>
                </div>
              </>
            )}
            {!simulated && agreement.chain.escrow_pda && (
              <div className="sm:col-span-2">
                <div className="text-xs text-slate-500">Escrow PDA</div>
                <SafeLink href={explorerAddressUrl(agreement.chain.escrow_pda)}>{agreement.chain.escrow_pda}</SafeLink>
              </div>
            )}
            {!simulated && agreement.chain.vault && (
              <div className="sm:col-span-2">
                <div className="text-xs text-slate-500">Vault (token account owned by the PDA)</div>
                <SafeLink href={explorerAddressUrl(agreement.chain.vault)}>{agreement.chain.vault}</SafeLink>
              </div>
            )}
            <div className="sm:col-span-2 text-xs text-slate-500">Token: {TOKEN_LABEL}</div>
          </div>

          <div>
            <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
              {simulated ? "Simulated action history" : "Transaction history"}
            </div>
            {agreement.transactions.length === 0 && <p className="text-sm text-slate-500">Nothing yet.</p>}
            <ul className="space-y-1 text-sm">
              {agreement.transactions.map((t, i) => (
                <li key={i} className="flex flex-wrap items-center gap-2">
                  <Badge tone={t.simulated ? "amber" : "green"}>{t.simulated ? "simulated" : "verified"}</Badge>
                  <span className="font-mono text-xs">{t.instruction}</span>
                  {t.milestone_index !== null && <span className="text-xs text-slate-500">milestone {t.milestone_index + 1}</span>}
                  <span className="text-xs text-slate-500">{formatTime(t.at)}</span>
                  {t.simulated ? (
                    <span className="text-xs text-amber-800">simulated, no transaction</span>
                  ) : t.signature ? (
                    <TxSignature signature={t.signature} />
                  ) : (
                    <span className="text-xs text-slate-500">read from the chain — no signature recorded</span>
                  )}
                </li>
              ))}
            </ul>
          </div>
        </div>
      </details>
    </div>
  );
}
