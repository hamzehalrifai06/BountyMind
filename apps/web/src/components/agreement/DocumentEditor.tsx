"use client";

import { useState } from "react";
import {
  MAX_MILESTONES,
  TIMING_PRESETS,
  formatAmount,
  parseAmount,
  type AgreementDocument,
  type Milestone,
} from "@/lib/agreement";

/** datetime-local value (local time) <-> unix seconds */
export function unixToLocalInput(unix: number): string {
  if (!unix) return "";
  const d = new Date(unix * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function localInputToUnix(value: string): number | null {
  if (!value) return null;
  const t = new Date(value).getTime();
  return Number.isNaN(t) ? null : Math.floor(t / 1000);
}

/**
 * Normalize an edited document before sending it: trim text, drop empty list items,
 * renumber milestone indexes and criterion ids, recompute total_amount from milestones
 * (integer base units, BigInt — never floating point) and apply the timing preset.
 */
export function normalizeDocument(doc: AgreementDocument): AgreementDocument {
  const clean = (xs: string[]) => xs.map((x) => x.trim()).filter(Boolean);
  const milestones: Milestone[] = doc.milestones.map((m, i) => ({
    ...m,
    index: i,
    title: m.title.trim(),
    description: m.description.trim(),
    deliverables: clean(m.deliverables),
    acceptance_criteria: m.acceptance_criteria
      .map((c) => c.text.trim())
      .filter(Boolean)
      .map((text, j) => ({ id: `m${i}-c${j}`, text })),
  }));
  const total = milestones.reduce((s, m) => s + BigInt(m.amount || "0"), 0n);
  return {
    ...doc,
    ...TIMING_PRESETS[doc.timing_mode],
    title: doc.title.trim(),
    summary: doc.summary.trim(),
    scope: clean(doc.scope),
    exclusions: clean(doc.exclusions),
    milestones,
    total_amount: total.toString(),
  };
}

function Lines({
  label,
  value,
  onChange,
  rows = 3,
  hint,
}: {
  label: string;
  value: string[];
  onChange: (v: string[]) => void;
  rows?: number;
  hint?: string;
}) {
  return (
    <label className="block text-sm">
      <span className="font-medium text-slate-800">{label}</span>
      {hint && <span className="ml-2 text-xs text-slate-500">{hint}</span>}
      <textarea
        className="mt-1 w-full rounded-lg border border-slate-300 p-2 text-sm"
        rows={rows}
        value={value.join("\n")}
        onChange={(e) => onChange(e.target.value.split("\n"))}
      />
    </label>
  );
}

function AmountInput({ value, onChange }: { value: string; onChange: (baseUnits: string) => void }) {
  const [raw, setRaw] = useState(() => formatAmount(value));
  const [bad, setBad] = useState(false);
  return (
    <div>
      <input
        className={`w-full rounded-lg border p-2 text-sm ${bad ? "border-rose-500" : "border-slate-300"}`}
        value={raw}
        inputMode="decimal"
        onChange={(e) => {
          setRaw(e.target.value);
          const parsed = parseAmount(e.target.value);
          setBad(parsed === null);
          if (parsed !== null) onChange(parsed);
        }}
      />
      {bad && <div className="mt-1 text-xs text-rose-700">Enter a positive amount with at most 6 decimals.</div>}
    </div>
  );
}

export default function DocumentEditor({
  doc,
  onChange,
  allowFinancialEdits,
}: {
  doc: AgreementDocument;
  onChange: (d: AgreementDocument) => void;
  /** Amounts and deadlines are human-entered terms; they are editable only by people, never by AI. */
  allowFinancialEdits: boolean;
}) {
  const set = (patch: Partial<AgreementDocument>) => onChange({ ...doc, ...patch });
  const setMilestone = (i: number, patch: Partial<Milestone>) =>
    set({ milestones: doc.milestones.map((m, j) => (j === i ? { ...m, ...patch } : m)) });

  return (
    <div className="space-y-4">
      <label className="block text-sm">
        <span className="font-medium text-slate-800">Title</span>
        <input
          className="mt-1 w-full rounded-lg border border-slate-300 p-2 text-sm"
          value={doc.title}
          onChange={(e) => set({ title: e.target.value })}
        />
      </label>
      <label className="block text-sm">
        <span className="font-medium text-slate-800">Summary</span>
        <textarea
          className="mt-1 w-full rounded-lg border border-slate-300 p-2 text-sm"
          rows={3}
          value={doc.summary}
          onChange={(e) => set({ summary: e.target.value })}
        />
      </label>
      <div className="grid gap-4 md:grid-cols-2">
        <Lines label="Scope" hint="one item per line" value={doc.scope} onChange={(scope) => set({ scope })} />
        <Lines
          label="Exclusions"
          hint="one item per line"
          value={doc.exclusions}
          onChange={(exclusions) => set({ exclusions })}
        />
      </div>

      <div className="space-y-4">
        {doc.milestones.map((m, i) => (
          <div key={i} className="rounded-lg border border-slate-200 bg-slate-50 p-4">
            <div className="mb-2 flex items-center justify-between">
              <div className="text-sm font-semibold text-slate-700">Milestone {i + 1}</div>
              {allowFinancialEdits && doc.milestones.length > 1 && (
                <button
                  type="button"
                  className="text-xs text-rose-700 hover:underline"
                  onClick={() => set({ milestones: doc.milestones.filter((_, j) => j !== i) })}
                >
                  Remove milestone
                </button>
              )}
            </div>
            <div className="grid gap-3 md:grid-cols-3">
              <label className="block text-sm md:col-span-1">
                <span className="font-medium text-slate-800">Title</span>
                <input
                  className="mt-1 w-full rounded-lg border border-slate-300 p-2 text-sm"
                  value={m.title}
                  onChange={(e) => setMilestone(i, { title: e.target.value })}
                />
              </label>
              <div className="text-sm">
                <span className="font-medium text-slate-800">Amount (BMT)</span>
                {allowFinancialEdits ? (
                  <div className="mt-1">
                    <AmountInput value={m.amount} onChange={(amount) => setMilestone(i, { amount })} />
                  </div>
                ) : (
                  <div className="mt-2 font-mono">{formatAmount(m.amount)}</div>
                )}
              </div>
              <label className="block text-sm">
                <span className="font-medium text-slate-800">Deadline</span>
                {allowFinancialEdits ? (
                  <input
                    type="datetime-local"
                    className="mt-1 w-full rounded-lg border border-slate-300 p-2 text-sm"
                    value={unixToLocalInput(m.deadline)}
                    onChange={(e) => {
                      const t = localInputToUnix(e.target.value);
                      if (t) setMilestone(i, { deadline: t });
                    }}
                  />
                ) : (
                  <div className="mt-2">{new Date(m.deadline * 1000).toLocaleString()}</div>
                )}
              </label>
            </div>
            <label className="mt-3 block text-sm">
              <span className="font-medium text-slate-800">Description</span>
              <textarea
                className="mt-1 w-full rounded-lg border border-slate-300 p-2 text-sm"
                rows={2}
                value={m.description}
                onChange={(e) => setMilestone(i, { description: e.target.value })}
              />
            </label>
            <div className="mt-3 grid gap-3 md:grid-cols-2">
              <Lines
                label="Deliverables"
                hint="one per line"
                value={m.deliverables}
                onChange={(deliverables) => setMilestone(i, { deliverables })}
              />
              <Lines
                label="Acceptance criteria"
                hint="one testable criterion per line (max 10)"
                rows={4}
                value={m.acceptance_criteria.map((c) => c.text)}
                onChange={(lines) =>
                  setMilestone(i, {
                    acceptance_criteria: lines.slice(0, 10).map((text, j) => ({ id: `m${i}-c${j}`, text })),
                  })
                }
              />
            </div>
          </div>
        ))}
        {allowFinancialEdits && doc.milestones.length < MAX_MILESTONES && (
          <button
            type="button"
            className="text-sm font-medium text-sky-700 hover:underline"
            onClick={() =>
              set({
                milestones: [
                  ...doc.milestones,
                  {
                    index: doc.milestones.length,
                    title: "",
                    description: "",
                    amount: "1000000",
                    deadline: Math.floor(Date.now() / 1000) + 7 * 86400,
                    deliverables: [""],
                    acceptance_criteria: [{ id: `m${doc.milestones.length}-c0`, text: "" }],
                  },
                ],
              })
            }
          >
            + Add milestone
          </button>
        )}
      </div>
    </div>
  );
}
