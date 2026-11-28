"use client";

import type { AdvisoryReport, Verdict } from "@/lib/api";
import type { AcceptanceCriterion } from "@/lib/agreement";
import { Badge, SafeLink, formatTime } from "../ui";

const VERDICT: Record<Verdict, { label: string; tone: string }> = {
  likely_met: { label: "Likely met", tone: "green" },
  not_met: { label: "Not met", tone: "red" },
  unable_to_verify: { label: "Unable to verify", tone: "amber" },
};

export default function AdvisoryView({
  report,
  criteria,
}: {
  report: AdvisoryReport;
  criteria: AcceptanceCriterion[];
}) {
  const textOf = (id: string) => criteria.find((c) => c.id === id)?.text ?? id;
  return (
    <div className="space-y-3 rounded-lg border border-violet-300 bg-violet-50/70 p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="rounded bg-violet-700 px-2 py-0.5 text-[11px] font-semibold uppercase text-white">
          AI advisory — not a decision
        </span>
        <span className="text-xs text-slate-500">
          {report.model} · {formatTime(report.generated_at)}
        </span>
      </div>
      <ul className="space-y-2">
        {report.criteria.map((c) => {
          const v = VERDICT[c.verdict] ?? { label: c.verdict, tone: "slate" };
          return (
            <li key={c.criterion_id} className="rounded border border-violet-200 bg-white p-2">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={v.tone}>{v.label}</Badge>
                <span className="font-mono text-xs text-slate-500">{c.criterion_id}</span>
                <span className="text-slate-800">{textOf(c.criterion_id)}</span>
              </div>
              <p className="mt-1 whitespace-pre-wrap text-slate-700">{c.reasoning}</p>
              {c.evidence_urls.length > 0 && (
                <div className="mt-1 text-xs">
                  Evidence:{" "}
                  {c.evidence_urls.map((u, i) => (
                    <span key={i} className="mr-2">
                      <SafeLink href={u} />
                    </span>
                  ))}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {report.evidence.length > 0 && (
        <details className="text-xs text-slate-600">
          <summary className="cursor-pointer">Evidence inspected ({report.evidence.length})</summary>
          <ul className="mt-1 space-y-1">
            {report.evidence.map((e, i) => (
              <li key={i}>
                <Badge tone={e.fetched ? "green" : "amber"}>{e.fetched ? "fetched" : "not fetched"}</Badge>{" "}
                <span className="text-slate-500">{e.kind}</span> <SafeLink href={e.url} />
                {e.error && <span className="ml-1 text-rose-700">({e.error})</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
      <p className="text-xs italic text-slate-600">{report.disclaimer}</p>
    </div>
  );
}
