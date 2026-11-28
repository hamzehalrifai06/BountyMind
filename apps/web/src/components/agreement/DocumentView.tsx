"use client";

import { DEMO_MODE_LABEL, TOKEN_LABEL, formatAmount, type AgreementDocument } from "@/lib/agreement";
import { formatDuration, Mono } from "../ui";

/** Read-only rendering of an agreement document. All text is rendered as plain text. */
export default function DocumentView({ doc }: { doc: AgreementDocument }) {
  return (
    <div className="space-y-4 text-sm text-slate-800">
      <div>
        <h3 className="text-xl font-semibold text-slate-900">{doc.title}</h3>
        <p className="mt-1 whitespace-pre-wrap">{doc.summary}</p>
      </div>
      {doc.timing_mode === "demo" && (
        <div className="rounded-lg border-2 border-amber-400 bg-amber-100 px-3 py-2 text-sm font-semibold text-amber-950">
          {DEMO_MODE_LABEL} (review {formatDuration(doc.review_window_secs)}, grace{" "}
          {formatDuration(doc.grace_period_secs)}, revision {formatDuration(doc.revision_extension_secs)}). Real
          defaults are 96h / 72h / 72h.
        </div>
      )}
      <dl className="grid gap-2 rounded-lg bg-slate-50 p-3 sm:grid-cols-2">
        <div>
          <dt className="text-xs text-slate-500">Client</dt>
          <dd><Mono>{doc.client_wallet}</Mono></dd>
        </div>
        <div>
          <dt className="text-xs text-slate-500">Freelancer</dt>
          <dd><Mono>{doc.freelancer_wallet}</Mono></dd>
        </div>
        <div>
          <dt className="text-xs text-slate-500">Total</dt>
          <dd className="font-semibold">
            {formatAmount(doc.total_amount)} <span className="font-normal text-slate-600">{TOKEN_LABEL}</span>
          </dd>
        </div>
        <div>
          <dt className="text-xs text-slate-500">Token mint</dt>
          <dd><Mono>{doc.mint}</Mono></dd>
        </div>
        <div>
          <dt className="text-xs text-slate-500">Time windows ({doc.timing_mode})</dt>
          <dd>
            Review {formatDuration(doc.review_window_secs)} · Grace {formatDuration(doc.grace_period_secs)} · Revision{" "}
            {formatDuration(doc.revision_extension_secs)}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-slate-500">Agreement id · version</dt>
          <dd><Mono>{doc.agreement_id}</Mono> · v{doc.version}</dd>
        </div>
      </dl>
      <div className="grid gap-4 md:grid-cols-2">
        <div>
          <h4 className="font-semibold">Scope</h4>
          <ul className="ml-5 list-disc">{doc.scope.map((s, i) => <li key={i}>{s}</li>)}</ul>
        </div>
        <div>
          <h4 className="font-semibold">Exclusions</h4>
          {doc.exclusions.length ? (
            <ul className="ml-5 list-disc">{doc.exclusions.map((s, i) => <li key={i}>{s}</li>)}</ul>
          ) : (
            <p className="text-slate-500">None listed.</p>
          )}
        </div>
      </div>
      <div className="space-y-3">
        {doc.milestones.map((m) => (
          <div key={m.index} className="rounded-lg border border-slate-200 p-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div className="font-semibold">
                {m.index + 1}. {m.title}
              </div>
              <div className="text-sm">
                <span className="font-semibold">{formatAmount(m.amount)} BMT</span> · due{" "}
                {new Date(m.deadline * 1000).toLocaleString()}
              </div>
            </div>
            <p className="mt-1 whitespace-pre-wrap text-slate-700">{m.description}</p>
            <div className="mt-2 grid gap-3 md:grid-cols-2">
              <div>
                <div className="text-xs font-semibold uppercase text-slate-500">Deliverables</div>
                <ul className="ml-5 list-disc">{m.deliverables.map((d, i) => <li key={i}>{d}</li>)}</ul>
              </div>
              <div>
                <div className="text-xs font-semibold uppercase text-slate-500">Acceptance criteria</div>
                <ul className="ml-1 space-y-1">
                  {m.acceptance_criteria.map((c) => (
                    <li key={c.id}>
                      <span className="mr-1 font-mono text-xs text-slate-500">{c.id}</span>
                      {c.text}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
