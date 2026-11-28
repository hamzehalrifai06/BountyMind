"use client";

import { useState } from "react";
import { api, errorMessage, type Agreement, type AdvisoryReport, type EscrowMilestoneMirror } from "@/lib/api";
import { formatAmount, type AgreementDocument } from "@/lib/agreement";
import type { ChainAction } from "@/lib/chain";
import {
  Button,
  ErrorBox,
  MILESTONE_STATUS,
  Notice,
  SafeLink,
  StatusPill,
  Unavailable,
  formatDuration,
  formatTime,
  useConfirm,
  useNow,
} from "../ui";
import AdvisoryView from "./AdvisoryView";

type Run = (
  label: string,
  chain: ChainAction,
  sim?: { milestone_index?: number; submission_id?: string; rejection_id?: string },
) => Promise<boolean>;

const MIN_EXPLANATION = 10;

/** One milestone in the agreement timeline. All actions go through `run` unchanged. */
export default function MilestoneCard({
  agreement,
  doc,
  ms,
  role,
  token,
  escrowActive,
  run,
  pending,
  onAgreement,
  isLast = false,
}: {
  agreement: Agreement;
  doc: AgreementDocument;
  ms: EscrowMilestoneMirror;
  role: "client" | "freelancer";
  token: string;
  escrowActive: boolean;
  run: Run;
  pending: string | null;
  onAgreement: (a: Agreement) => void;
  isLast?: boolean;
}) {
  const now = useNow();
  const { confirm, dialog } = useConfirm();
  const m = doc.milestones[ms.index];
  const escrow = agreement.escrow!;
  const simulated = agreement.execution_mode === "simulated";
  const reviewEnd = ms.submitted_at + escrow.review_window_secs;
  const reclaimAfter = ms.deadline + escrow.grace_period_secs;
  const busy = pending !== null;
  const amount = `${formatAmount(ms.amount)} BMT`;
  const simNote = simulated ? "Simulated — no real tokens move and no transaction is created." : undefined;
  const chainNote = simulated ? "" : " Your wallet will ask you to sign a Devnet transaction.";

  const canSubmit = role === "freelancer" && escrowActive && ms.status === "Pending";
  const canApprove = role === "client" && escrowActive && ms.status === "Submitted";
  const canReject = canApprove && now <= reviewEnd;
  const canClaim = role === "freelancer" && escrowActive && ms.status === "Submitted" && now > reviewEnd;
  const canReclaim = role === "client" && escrowActive && ms.status === "Pending" && now > reclaimAfter;

  const submissions = agreement.submissions.filter((s) => s.milestone_index === ms.index);
  const rejections = agreement.rejections.filter((r) => r.milestone_index === ms.index);

  const [links, setLinks] = useState("");
  const [notes, setNotes] = useState("");
  const [rejectOpen, setRejectOpen] = useState(false);
  const [criterionId, setCriterionId] = useState("");
  const [explanation, setExplanation] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const [advisoryBusy, setAdvisoryBusy] = useState<string | null>(null);
  const [freshReports, setFreshReports] = useState<Record<string, AdvisoryReport>>({});

  async function submit() {
    const list = links
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (list.length === 0 || list.length > 10) return setLocalError("Add 1–10 public https links.");
    if (list.some((l) => !l.startsWith("https://"))) return setLocalError("Only https:// links are accepted.");
    setLocalError(null);
    const ok0 = await confirm({
      title: `Submit milestone ${ms.index + 1}?`,
      body: (
        <>
          <p>
            You are submitting {list.length} link(s) as evidence for <strong>{m?.title}</strong>. The client then has{" "}
            <strong>{formatDuration(escrow.review_window_secs)}</strong> to approve or reject.
          </p>
          <p>If the client does not respond in time, you can claim the payment yourself.{chainNote}</p>
        </>
      ),
      confirmLabel: "Submit work",
      tone: "accent",
      note: simNote,
    });
    if (!ok0) return;
    try {
      const res = await api.submit(token, agreement.id, ms.index, list, notes.trim());
      const ok = await run(
        `Submit milestone ${ms.index + 1}`,
        { kind: "submit_milestone", doc, index: ms.index, contentHash: res.content_hash },
        { milestone_index: ms.index, submission_id: res.submission_id },
      );
      if (ok) {
        setLinks("");
        setNotes("");
      }
    } catch (e) {
      setLocalError(errorMessage(e));
    }
  }

  async function approve() {
    const ok = await confirm({
      title: `Approve milestone ${ms.index + 1} and release payment?`,
      body: (
        <>
          <p>
            <strong>{amount}</strong> will be released from the escrow to the freelancer for <strong>{m?.title}</strong>.
          </p>
          <p>This cannot be undone.{chainNote}</p>
        </>
      ),
      confirmLabel: `Release ${amount}`,
      tone: "accent",
      note: simNote,
    });
    if (!ok) return;
    await run(`Approve milestone ${ms.index + 1}`, { kind: "approve_milestone", doc, index: ms.index }, { milestone_index: ms.index });
  }

  async function reject() {
    if (!criterionId) return setLocalError("Choose the acceptance criterion that is not met.");
    if (explanation.trim().length < MIN_EXPLANATION) return setLocalError("Explain what is missing (at least a sentence).");
    setLocalError(null);
    const second = ms.rejection_count >= 1;
    const crit = m?.acceptance_criteria.find((c) => c.id === criterionId);
    const ok0 = await confirm({
      title: second ? "Second rejection — funds will be frozen" : `Reject milestone ${ms.index + 1}?`,
      body: second ? (
        <>
          <p>
            This is the <strong>second and final</strong> rejection. The milestone becomes <strong>Disputed</strong> and its{" "}
            {amount} stay locked in the escrow. Neither side can release or reclaim them alone.
          </p>
          <p className="text-xs text-slate-500">Unmet criterion: {crit?.text}</p>
        </>
      ) : (
        <>
          <p>
            The freelancer will see the unmet criterion and your explanation, and gets a revision period of{" "}
            <strong>{formatDuration(escrow.revision_extension_secs)}</strong> to resubmit.
          </p>
          <p className="text-xs text-slate-500">Unmet criterion: {crit?.text}</p>
          <p className="text-xs text-slate-500">A second rejection would freeze the funds as Disputed.{chainNote}</p>
        </>
      ),
      confirmLabel: second ? "Reject and freeze funds" : "Reject submission",
      tone: "danger",
      note: simNote,
    });
    if (!ok0) return;
    try {
      const res = await api.reject(token, agreement.id, ms.index, criterionId, explanation.trim());
      const ok = await run(
        `Reject milestone ${ms.index + 1}`,
        {
          kind: "reject_milestone",
          doc,
          index: ms.index,
          criterionIndex: res.criterion_index,
          reasonHash: res.reason_hash,
        },
        { milestone_index: ms.index, rejection_id: res.rejection_id },
      );
      if (ok) {
        setCriterionId("");
        setExplanation("");
        setRejectOpen(false);
      }
    } catch (e) {
      setLocalError(errorMessage(e));
    }
  }

  async function claim() {
    const ok = await confirm({
      title: `Claim ${amount}?`,
      body: (
        <p>
          The client did not approve or reject milestone {ms.index + 1} within the review window, so the agreement lets you
          claim the payment.{chainNote}
        </p>
      ),
      confirmLabel: `Claim ${amount}`,
      tone: "accent",
      note: simNote,
    });
    if (!ok) return;
    await run(`Claim milestone ${ms.index + 1} after timeout`, { kind: "claim_after_timeout", doc, index: ms.index }, { milestone_index: ms.index });
  }

  async function reclaim() {
    const ok = await confirm({
      title: `Reclaim ${amount}?`,
      body: (
        <p>
          Milestone {ms.index + 1} was not submitted before its deadline plus the grace period. Reclaiming returns its{" "}
          {amount} to you and closes the milestone; the freelancer can no longer submit it.{chainNote}
        </p>
      ),
      confirmLabel: `Reclaim ${amount}`,
      tone: "danger",
      note: simNote,
    });
    if (!ok) return;
    await run(`Reclaim milestone ${ms.index + 1}`, { kind: "reclaim_expired", doc, index: ms.index }, { milestone_index: ms.index });
  }

  async function advisory(submissionId: string) {
    setAdvisoryBusy(submissionId);
    setLocalError(null);
    try {
      const report = await api.advisory(token, submissionId);
      setFreshReports((r) => ({ ...r, [submissionId]: report }));
      // Refresh so the other party's view and the stored list stay in sync.
      onAgreement(await api.getAgreement(token, agreement.id));
    } catch (e) {
      setLocalError(errorMessage(e));
    } finally {
      setAdvisoryBusy(null);
    }
  }

  const reportFor = (sid: string) =>
    freshReports[sid] ?? agreement.advisories.find((a) => a.submission_id === sid)?.report;

  /** Plain-language reason when the viewer has nothing to do on this milestone. */
  function waitingReason(): string | null {
    if (canSubmit || canApprove || canClaim || canReclaim) return null;
    if (!escrowActive && (ms.status === "Pending" || ms.status === "Submitted")) {
      return escrow.status === "AwaitingAcceptance"
        ? "Actions open once the freelancer accepts the funded agreement."
        : "Actions are unavailable while the escrow is not active.";
    }
    if (ms.status === "Pending") {
      return role === "client"
        ? now > reclaimAfter
          ? null
          : `Waiting for the freelancer to submit. If nothing is submitted by the deadline plus grace period, you can reclaim this amount in ${formatDuration(reclaimAfter - now)}.`
        : null;
    }
    if (ms.status === "Submitted" && role === "freelancer") {
      return `The client has ${formatDuration(reviewEnd - now)} left to review. If they do not respond, you can claim the payment.`;
    }
    return MILESTONE_STATUS[ms.status].help;
  }
  const reason = waitingReason();
  const dot = MILESTONE_STATUS[ms.status].dot;

  return (
    <li className="relative pl-10">
      {dialog}
      {/* timeline rail */}
      {!isLast && <span aria-hidden className="absolute left-[13px] top-8 bottom-[-12px] w-0.5 bg-slate-200" />}
      <span
        aria-hidden
        className={`absolute left-0 top-1 flex h-7 w-7 items-center justify-center rounded-full border-2 text-xs font-semibold ${dot} ${
          ms.status === "Pending" ? "text-slate-600" : "text-white"
        }`}
      >
        {ms.status === "Paid" ? "✓" : ms.index + 1}
      </span>

      <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="text-xs font-medium uppercase tracking-wide text-slate-500">Milestone {ms.index + 1}</div>
            <h3 className="font-semibold text-slate-900">{m?.title ?? `Milestone ${ms.index + 1}`}</h3>
          </div>
          <div className="flex items-center gap-2">
            <StatusPill status={ms.status} />
            <span className="text-base font-semibold tabular-nums text-slate-900">{amount}</span>
          </div>
        </div>

        <dl className="mt-3 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
          <div className="flex gap-2">
            <dt className="text-slate-500">Deadline</dt>
            <dd className="text-slate-800">
              {formatTime(ms.deadline)}
              {m && ms.deadline !== m.deadline && <span className="text-xs text-slate-500"> (extended after rejection)</span>}
            </dd>
          </div>
          <div className="flex gap-2">
            <dt className="text-slate-500">Rejections</dt>
            <dd className="text-slate-800">{ms.rejection_count} of 2</dd>
          </div>
          {ms.status === "Submitted" && (
            <div className="flex gap-2 sm:col-span-2">
              <dt className="text-slate-500">Review window</dt>
              <dd className="font-medium text-slate-800">
                {now <= reviewEnd ? `${formatDuration(reviewEnd - now)} left for the client` : "ended — the freelancer may claim"}
              </dd>
            </div>
          )}
          {ms.status === "Pending" && ms.rejection_count > 0 && (
            <div className="flex gap-2 sm:col-span-2">
              <dt className="text-slate-500">Revision</dt>
              <dd className="font-medium text-slate-800">resubmit before {formatTime(ms.deadline)}</dd>
            </div>
          )}
        </dl>

        {m && m.acceptance_criteria.length > 0 && (
          <div className="mt-3">
            <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">Acceptance criteria</div>
            <ul className="mt-1 space-y-1 text-sm text-slate-700">
              {m.acceptance_criteria.map((c) => (
                <li key={c.id} className="flex gap-2">
                  <span className="mt-0.5 shrink-0 font-mono text-[11px] text-slate-400">{c.id}</span>
                  <span>{c.text}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {ms.status === "Disputed" && (
          <div className="mt-3">
            <Notice tone="warn">
              <strong>Disputed — funds frozen.</strong> This milestone was rejected twice. Its funds stay in the escrow;
              neither party can release or reclaim them alone. This MVP has no arbitrator, so resolution needs mutual
              agreement outside the contract.
            </Notice>
          </div>
        )}

        {rejections.length > 0 && (
          <div className="mt-4 space-y-2 text-sm">
            <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">Rejections</div>
            {rejections.map((r, i) => (
              <div key={r.id} className="rounded-lg border border-rose-200 bg-rose-50/60 p-3">
                <div className="text-xs font-medium text-rose-800">
                  Rejection {i + 1} · unmet criterion <span className="font-mono">{r.criterion_id}</span>
                </div>
                <div className="text-slate-800">{m?.acceptance_criteria.find((c) => c.id === r.criterion_id)?.text}</div>
                <p className="mt-1 whitespace-pre-wrap text-slate-700">&ldquo;{r.explanation}&rdquo;</p>
                <div className="mt-1 text-xs text-slate-500">
                  {formatTime(r.created_at)} · {simulated ? "simulated" : r.onchain ? "recorded on-chain" : "not yet confirmed on-chain"}
                </div>
              </div>
            ))}
          </div>
        )}

        {submissions.length > 0 && (
          <div className="mt-4 space-y-2 text-sm">
            <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">Submitted evidence</div>
            {submissions.map((s, i) => {
              const report = reportFor(s.id);
              return (
                <div key={s.id} className="rounded-lg border border-slate-200 bg-slate-50/50 p-3">
                  <div className="text-xs text-slate-500">
                    Submission {i + 1} · {formatTime(s.created_at)} ·{" "}
                    {simulated ? "simulated" : s.onchain ? "recorded on-chain" : "not yet confirmed on-chain"}
                  </div>
                  <ul className="mt-1 space-y-0.5">
                    {s.links.map((l, j) => (
                      <li key={j}>
                        <SafeLink href={l} />
                      </li>
                    ))}
                  </ul>
                  {s.notes && <p className="mt-1 whitespace-pre-wrap text-slate-700">{s.notes}</p>}
                  <div className="mt-2">
                    {report ? (
                      <AdvisoryView report={report} criteria={m?.acceptance_criteria ?? []} />
                    ) : (
                      <Button variant="secondary" onClick={() => advisory(s.id)} disabled={advisoryBusy !== null}>
                        {advisoryBusy === s.id ? "Reviewing the evidence…" : "Generate advisory evidence report"}
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <div className="mt-4 space-y-3">
          {canSubmit && (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50/40 p-4 text-sm">
              <div className="font-semibold text-slate-900">
                {ms.rejection_count > 0 ? "Resubmit revised work" : "Submit your work"}
              </div>
              <p className="mt-0.5 text-xs text-slate-600">
                Public https links (one per line, up to 10) and optional notes. Do not include private files or secrets.
              </p>
              <label className="mt-3 block text-xs font-medium text-slate-700" htmlFor={`links-${ms.index}`}>
                Evidence links
              </label>
              <textarea
                id={`links-${ms.index}`}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white p-2 font-mono text-xs"
                rows={3}
                placeholder={"https://github.com/you/repo\nhttps://demo.example.com"}
                value={links}
                onChange={(e) => setLinks(e.target.value)}
              />
              <label className="mt-2 block text-xs font-medium text-slate-700" htmlFor={`notes-${ms.index}`}>
                Notes for the client
              </label>
              <textarea
                id={`notes-${ms.index}`}
                className="mt-1 w-full rounded-lg border border-slate-300 bg-white p-2"
                rows={3}
                maxLength={4000}
                placeholder="What you delivered and how it meets each criterion"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
              <div className="mt-3">
                <Button variant="accent" onClick={submit} disabled={busy}>
                  {pending?.startsWith("Submit") ? "Submitting…" : ms.rejection_count > 0 ? "Resubmit milestone" : "Submit milestone"}
                </Button>
              </div>
            </div>
          )}

          {canApprove && (
            <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-4 text-sm">
              <div className="font-semibold text-slate-900">Your review</div>
              <p className="mt-0.5 text-xs text-slate-600">
                Check the evidence against the acceptance criteria above. The advisory report can help, but the decision is
                yours.
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <Button variant="accent" onClick={approve} disabled={busy}>
                  {pending?.startsWith("Approve") ? "Approving…" : `Approve and release ${amount}`}
                </Button>
                {canReject && !rejectOpen && (
                  <Button variant="secondary" onClick={() => setRejectOpen(true)} disabled={busy}>
                    Reject…
                  </Button>
                )}
              </div>
              {!canReject && (
                <div className="mt-3">
                  <Unavailable>The review window has closed, so rejection is no longer possible. You can still approve.</Unavailable>
                </div>
              )}

              {canReject && rejectOpen && m && (
                <div className="mt-4 rounded-xl border border-rose-200 bg-white p-4">
                  <div className="font-semibold text-rose-900">
                    Reject — step 1: which criterion is not met?
                  </div>
                  <p className="mt-0.5 text-xs text-slate-600">
                    Rejection {ms.rejection_count + 1} of 2.
                    {ms.rejection_count === 1 && <strong className="text-rose-800"> This one freezes the funds as Disputed.</strong>}
                  </p>
                  <fieldset className="mt-2 space-y-1.5">
                    <legend className="sr-only">Unmet acceptance criterion</legend>
                    {m.acceptance_criteria.map((c) => (
                      <label
                        key={c.id}
                        className={`flex cursor-pointer gap-2 rounded-lg border p-2 text-sm ${
                          criterionId === c.id ? "border-rose-400 bg-rose-50" : "border-slate-200 hover:bg-slate-50"
                        }`}
                      >
                        <input
                          type="radio"
                          name={`crit-${ms.index}`}
                          value={c.id}
                          checked={criterionId === c.id}
                          onChange={() => setCriterionId(c.id)}
                          className="mt-1 accent-rose-700"
                        />
                        <span>
                          <span className="font-mono text-[11px] text-slate-400">{c.id}</span> {c.text}
                        </span>
                      </label>
                    ))}
                  </fieldset>
                  <label className="mt-3 block font-semibold text-rose-900" htmlFor={`expl-${ms.index}`}>
                    Step 2: explain what is missing
                  </label>
                  <textarea
                    id={`expl-${ms.index}`}
                    className="mt-1 w-full rounded-lg border border-slate-300 p-2"
                    rows={3}
                    maxLength={4000}
                    placeholder="Be specific so the freelancer knows exactly what to fix"
                    value={explanation}
                    onChange={(e) => setExplanation(e.target.value)}
                  />
                  <div className="text-right text-xs text-slate-500">
                    {explanation.trim().length < MIN_EXPLANATION
                      ? `${MIN_EXPLANATION - explanation.trim().length} more characters needed`
                      : `${explanation.length} / 4000`}
                  </div>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <Button
                      variant="danger"
                      onClick={reject}
                      disabled={busy || !criterionId || explanation.trim().length < MIN_EXPLANATION}
                    >
                      {pending?.startsWith("Reject") ? "Rejecting…" : "Continue to reject"}
                    </Button>
                    <Button variant="ghost" onClick={() => setRejectOpen(false)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}

          {canClaim && (
            <Button variant="accent" onClick={claim} disabled={busy}>
              {pending?.startsWith("Claim") ? "Claiming…" : `Claim ${amount} (client did not respond)`}
            </Button>
          )}

          {canReclaim && (
            <div className="space-y-2">
              <Unavailable>
                The deadline plus grace period has passed without a submission. The freelancer can still submit late until
                you reclaim.
              </Unavailable>
              <Button variant="secondary" onClick={reclaim} disabled={busy}>
                {pending?.startsWith("Reclaim") ? "Reclaiming…" : `Reclaim ${amount}`}
              </Button>
            </div>
          )}

          {reason && <Unavailable>{reason}</Unavailable>}
          <ErrorBox error={localError} />
        </div>
      </div>
    </li>
  );
}
