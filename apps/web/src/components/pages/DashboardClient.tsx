"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import SignInGate from "@/components/SignInGate";
import { Badge, Button, EmptyState, ErrorBox, Loading, StatusPill, buttonClass, shortKey, useNow } from "@/components/ui";
import { api, errorMessage, type Agreement } from "@/lib/api";
import { formatAmount } from "@/lib/agreement";
import { useAuth } from "@/lib/auth";
import { STAGES, nextStep, roleOf, stageIndex, sumBy, type Bucket } from "@/lib/progress";

export default function Dashboard() {
  return <SignInGate>{({ wallet, token }) => <AgreementList wallet={wallet} token={token} />}</SignInGate>;
}

const SECTIONS: { bucket: Bucket; title: string; hint: string }[] = [
  { bucket: "action", title: "Needs your action", hint: "Something here is waiting for you." },
  { bucket: "waiting", title: "Waiting on the other party", hint: "Nothing to do right now." },
  { bucket: "active", title: "In progress", hint: "" },
  { bucket: "closed", title: "Completed and closed", hint: "" },
];

function AgreementList({ wallet, token }: { wallet: string; token: string }) {
  const { demoRole } = useAuth();
  const now = useNow();
  const [items, setItems] = useState<Agreement[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setItems(await api.listAgreements(token));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial data load
    void load();
  }, [load]);

  const canCreate = demoRole !== "freelancer";
  const rows = (items ?? []).map((a) => {
    const role = roleOf(a, wallet);
    return { a, role, step: nextStep(a, role, now) };
  });
  const count = (b: Bucket) => rows.filter((r) => r.step.bucket === b).length;
  const inEscrow = rows.reduce(
    (t, { a }) => (a.escrow && a.escrow.status !== "Cancelled" ? t + sumBy(a, "Pending") + sumBy(a, "Submitted") + sumBy(a, "Disputed") : t),
    0n,
  );
  const paid = rows.reduce((t, { a }) => t + sumBy(a, "Paid"), 0n);

  const newButton = (
    <Link href="/app/new" className={buttonClass("accent", "lg")}>
      <span aria-hidden className="text-base leading-none">+</span> New agreement
    </Link>
  );

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">My agreements</h1>
          <p className="mt-1 text-sm text-slate-600">
            {demoRole === "freelancer"
              ? "Agreements a client has drafted for you appear here."
              : "Draft an agreement, fund it, and release payment milestone by milestone."}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={load} disabled={loading}>
            {loading ? "Refreshing…" : "Refresh"}
          </Button>
          {canCreate && newButton}
        </div>
      </div>

      {items && items.length > 0 && (
        <div className="grid gap-3 sm:grid-cols-4">
          <Stat label="Needs your action" value={String(count("action"))} highlight={count("action") > 0} />
          <Stat label="Waiting on others" value={String(count("waiting"))} />
          <Stat label="Held in escrow" value={`${formatAmount(inEscrow.toString())}`} unit="BMT" />
          <Stat label="Paid out" value={`${formatAmount(paid.toString())}`} unit="BMT" />
        </div>
      )}

      <ErrorBox error={error} />
      {items === null && !error && <Loading>Loading your agreements…</Loading>}

      {items && items.length === 0 && (
        <EmptyState
          title="No agreements yet"
          action={canCreate ? newButton : undefined}
        >
          {canCreate
            ? "Start by describing the work. You set the amounts and deadlines; AI helps make the terms clear."
            : "Agreements appear here once the client drafts one addressed to you. Sign in as the Demo Client in another window to create one."}
        </EmptyState>
      )}

      {SECTIONS.map((s) => {
        const list = rows.filter((r) => r.step.bucket === s.bucket);
        if (list.length === 0) return null;
        return (
          <section key={s.bucket} className="space-y-3">
            <div className="flex items-baseline gap-2">
              <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-700">{s.title}</h2>
              <span className="text-xs text-slate-500">{list.length}</span>
            </div>
            <div className="grid gap-3">
              {list.map(({ a, role, step }) => (
                <AgreementRow key={a.id} a={a} role={role} step={step.text} urgent={s.bucket === "action"} />
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function Stat({ label, value, unit, highlight }: { label: string; value: string; unit?: string; highlight?: boolean }) {
  return (
    <div className={`rounded-xl border bg-white px-4 py-3 ${highlight ? "border-amber-300 ring-1 ring-amber-200" : "border-slate-200"}`}>
      <div className="text-xs font-medium text-slate-500">{label}</div>
      <div className="mt-1 text-xl font-semibold tabular-nums text-slate-900">
        {value} {unit && <span className="text-xs font-medium text-slate-500">{unit}</span>}
      </div>
    </div>
  );
}

function AgreementRow({
  a,
  role,
  step,
  urgent,
}: {
  a: Agreement;
  role: "client" | "freelancer" | null;
  step: string;
  urgent: boolean;
}) {
  const v = a.versions.find((x) => x.version === (a.funded_version ?? a.current_version)) ?? a.versions[a.versions.length - 1];
  const stage = stageIndex(a);
  const counterparty = role === "client" ? a.freelancer_wallet : a.client_wallet;
  return (
    <Link
      href={`/app/agreements/${a.id}`}
      className={`group block rounded-2xl border bg-white p-4 shadow-sm transition hover:border-slate-400 hover:shadow sm:p-5 ${
        urgent ? "border-l-4 border-slate-200 border-l-amber-400" : "border-slate-200"
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="truncate font-semibold text-slate-900 group-hover:text-slate-700">{v?.document.title ?? a.id}</div>
          <div className="mt-0.5 text-sm text-slate-600">
            {v && <>{formatAmount(v.document.total_amount)} BMT · {v.document.milestones.length} milestone(s) · </>}
            with {role === "client" ? "freelancer" : "client"} {shortKey(counterparty)}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone={role === "client" ? "navy" : "violet"}>{role === "client" ? "You pay" : role === "freelancer" ? "You deliver" : "Viewer"}</Badge>
          {a.execution_mode === "simulated" ? <Badge tone="amber">Simulated</Badge> : <Badge tone="green">Devnet</Badge>}
          {v?.document.timing_mode === "demo" && <Badge tone="amber">Demo windows</Badge>}
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <div className={`flex items-center gap-2 text-sm font-medium ${urgent ? "text-amber-800" : "text-slate-700"}`}>
          {urgent && <span className="h-2 w-2 rounded-full bg-amber-500" aria-hidden />}
          {step}
          <span aria-hidden className="text-slate-400 transition group-hover:translate-x-0.5">→</span>
        </div>
        {stage >= 0 ? (
          <ol className="flex items-center gap-1" aria-label={`Stage: ${STAGES[stage]}`}>
            {STAGES.map((st, i) => (
              <li
                key={st}
                title={st}
                className={`h-1.5 w-6 rounded-full ${i <= stage ? (stage === 4 ? "bg-emerald-500" : "bg-slate-800") : "bg-slate-200"}`}
              />
            ))}
            <span className="ml-2 text-xs text-slate-500">{STAGES[stage]}</span>
          </ol>
        ) : (
          <Badge>Cancelled</Badge>
        )}
      </div>

      {a.escrow && a.escrow.milestones.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {a.escrow.milestones.map((m) => (
            <span key={m.index} className="inline-flex items-center gap-1 text-xs text-slate-500">
              M{m.index + 1} <StatusPill status={m.status} />
            </span>
          ))}
        </div>
      )}
    </Link>
  );
}
