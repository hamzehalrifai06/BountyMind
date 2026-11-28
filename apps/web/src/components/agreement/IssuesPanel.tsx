"use client";

import type { Issue } from "@/lib/api";
import { Badge, Panel } from "../ui";

export default function IssuesPanel({
  issues,
  questions = [],
  model,
  title = "Ambiguities and clarification questions",
}: {
  issues: Issue[];
  questions?: string[];
  model?: string;
  title?: string;
}) {
  return (
    <Panel kind="ai" title={title}>
      <div className="space-y-3 text-sm">
        <p className="text-slate-600">
          The AI flags vague or untestable terms. It does not decide anything: answer the questions by editing the
          agreement, then re-run the check.
          {model && <span className="ml-1 text-xs text-slate-500">Model: {model}</span>}
        </p>
        {issues.length === 0 && questions.length === 0 && (
          <p className="text-emerald-800">No ambiguities were reported. Review the agreement yourself before approving.</p>
        )}
        {issues.map((issue, i) => (
          <div key={i} className="rounded-lg border border-violet-200 bg-white p-3">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={issue.severity === "high" ? "red" : issue.severity === "medium" ? "amber" : "slate"}>
                {issue.severity}
              </Badge>
              <span className="font-mono text-xs text-slate-500">{issue.field}</span>
            </div>
            <p className="mt-1 text-slate-800">{issue.problem}</p>
            <p className="mt-1 font-medium text-violet-900">Q: {issue.question}</p>
          </div>
        ))}
        {questions.length > 0 && (
          <div>
            <div className="font-semibold text-violet-900">Questions for the client</div>
            <ul className="ml-5 list-disc">{questions.map((q, i) => <li key={i}>{q}</li>)}</ul>
          </div>
        )}
      </div>
    </Panel>
  );
}
