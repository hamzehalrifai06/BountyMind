"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { PublicKey } from "@solana/web3.js";
import SignInGate from "@/components/SignInGate";
import { Button, ErrorBox, Notice, Panel } from "@/components/ui";
import DocumentEditor, { localInputToUnix, normalizeDocument } from "@/components/agreement/DocumentEditor";
import IssuesPanel from "@/components/agreement/IssuesPanel";
import { api, errorMessage, type ExecutionMode, type Issue } from "@/lib/api";
import {
  DEMO_MODE_LABEL,
  MAX_MILESTONES,
  TOKEN_LABEL,
  parseAmount,
  type AgreementDocument,
  type TimingMode,
} from "@/lib/agreement";
import { hashDocument } from "@/lib/canonical";
import { devnetConfigProblem } from "@/lib/config";
import { useAuth } from "@/lib/auth";

export default function NewAgreementPage() {
  return <SignInGate>{({ wallet, token }) => <NewAgreement wallet={wallet} token={token} />}</SignInGate>;
}

interface MilestoneInput {
  title: string;
  amount: string; // decimal as typed
  deadline: string; // datetime-local
}

function isPubkey(v: string) {
  try {
    new PublicKey(v.trim());
    return true;
  } catch {
    return false;
  }
}

function NewAgreement({ wallet, token }: { wallet: string; token: string }) {
  const router = useRouter();
  const [brief, setBrief] = useState("");
  const [freelancer, setFreelancer] = useState("");
  const [timingMode, setTimingMode] = useState<TimingMode>("demo");
  const [executionMode, setExecutionMode] = useState<ExecutionMode>("simulated");
  const { demoRole } = useAuth();

  // Local demo sessions may only create simulated agreements with the Demo Freelancer.
  useEffect(() => {
    if (!demoRole) return;
    let cancelled = false;
    api
      .health()
      .then((h) => {
        if (!cancelled && h.demo_identities) setFreelancer(h.demo_identities.freelancer);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [demoRole]);
  const [milestones, setMilestones] = useState<MilestoneInput[]>([{ title: "", amount: "", deadline: "" }]);

  const [doc, setDoc] = useState<AgreementDocument | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [questions, setQuestions] = useState<string[]>([]);
  const [model, setModel] = useState<string | undefined>();
  const [hash, setHash] = useState<string | null>(null);

  const [busy, setBusy] = useState<null | "draft" | "check" | "create" | "hash">(null);
  const [error, setError] = useState<string | null>(null);

  const devnetProblem = devnetConfigProblem();

  function validateForm(): string | null {
    if (brief.trim().length < 20) return "Describe the project in at least a few sentences.";
    if (!isPubkey(freelancer)) return "Freelancer wallet must be a valid Solana address.";
    if (freelancer.trim() === wallet) return "The freelancer must be a different wallet from yours (the client).";
    for (const [i, m] of milestones.entries()) {
      if (!m.title.trim()) return `Milestone ${i + 1}: enter a title.`;
      if (parseAmount(m.amount) === null) return `Milestone ${i + 1}: enter a positive amount (max 6 decimals).`;
      const t = localInputToUnix(m.deadline);
      if (!t || t <= Date.now() / 1000) return `Milestone ${i + 1}: choose a deadline in the future.`;
    }
    if (executionMode === "devnet" && devnetProblem) return devnetProblem;
    if (demoRole === "freelancer") return "Sign in as the Demo Client to create an agreement.";
    if (demoRole && executionMode !== "simulated") return "Local demo sessions can only create simulated agreements.";
    return null;
  }

  async function draft() {
    const problem = validateForm();
    if (problem) {
      setError(problem);
      return;
    }
    setBusy("draft");
    setError(null);
    setDoc(null);
    setHash(null);
    try {
      const res = await api.draft(token, {
        brief: brief.trim(),
        client_wallet: wallet,
        freelancer_wallet: freelancer.trim(),
        timing_mode: timingMode,
        milestones: milestones.map((m) => ({
          title: m.title.trim(),
          amount: parseAmount(m.amount)!,
          deadline: localInputToUnix(m.deadline)!,
        })),
      });
      setDoc(res.document);
      setIssues(res.issues);
      setQuestions(res.questions);
      setModel(res.model);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function recheck() {
    if (!doc) return;
    setBusy("check");
    setError(null);
    try {
      const res = await api.check(token, normalizeDocument(doc));
      setIssues(res.issues);
      setQuestions([]);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function previewHash() {
    if (!doc) return;
    setBusy("hash");
    setError(null);
    try {
      setHash((await hashDocument(normalizeDocument(doc))).hash);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function create() {
    if (!doc) return;
    setBusy("create");
    setError(null);
    try {
      const a = await api.createAgreement(token, normalizeDocument(doc), executionMode);
      router.push(`/app/agreements/${a.id}`);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(null);
    }
  }

  const setM = (i: number, patch: Partial<MilestoneInput>) =>
    setMilestones(milestones.map((m, j) => (j === i ? { ...m, ...patch } : m)));

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold text-slate-900">New agreement</h1>

      <Panel kind="offchain" title="1. Describe the project" label="Your input (client)">
        <div className="space-y-4 text-sm">
          <label className="block">
            <span className="font-medium text-slate-800">Project brief</span>
            <textarea
              className="mt-1 w-full rounded-lg border border-slate-300 p-2"
              rows={5}
              value={brief}
              maxLength={6000}
              placeholder="What needs to be built, for whom, and what “done” means to you."
              onChange={(e) => setBrief(e.target.value)}
            />
          </label>
          <div className="grid gap-4 md:grid-cols-2">
            <label className="block">
              <span className="font-medium text-slate-800">Freelancer wallet (Solana address)</span>
              <input
                className="mt-1 w-full rounded-lg border border-slate-300 p-2 font-mono text-xs"
                value={freelancer}
                onChange={(e) => setFreelancer(e.target.value)}
              />
            </label>
            <div>
              <span className="font-medium text-slate-800">Client wallet (you)</span>
              <div className="mt-2 break-all font-mono text-xs">{wallet}</div>
            </div>
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            <fieldset>
              <legend className="font-medium text-slate-800">Time windows</legend>
              <label className="mt-1 flex items-center gap-2">
                <input type="radio" checked={timingMode === "standard"} onChange={() => setTimingMode("standard")} />
                Standard — review 96h, grace 72h, revision 72h
              </label>
              <label className="flex items-center gap-2">
                <input type="radio" checked={timingMode === "demo"} onChange={() => setTimingMode("demo")} />
                Demo — 120s each ({DEMO_MODE_LABEL})
              </label>
            </fieldset>
            <fieldset>
              <legend className="font-medium text-slate-800">Execution</legend>
              <label className="mt-1 flex items-center gap-2">
                <input type="radio" checked={executionMode === "simulated"} onChange={() => setExecutionMode("simulated")} />
                Simulated — no real Solana transactions
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  checked={executionMode === "devnet"}
                  disabled={!!devnetProblem || !!demoRole}
                  onChange={() => setExecutionMode("devnet")}
                />
                Solana Devnet — real transactions with the {TOKEN_LABEL}
              </label>
              {demoRole ? (
                <p className="mt-1 text-xs text-amber-800">Local demo session: simulated only (no real transactions).</p>
              ) : (
                devnetProblem && <p className="mt-1 text-xs text-amber-800">{devnetProblem}</p>
              )}
            </fieldset>
          </div>

          <div>
            <div className="font-medium text-slate-800">Milestones (you set amounts and deadlines — the AI never does)</div>
            <div className="mt-2 space-y-2">
              {milestones.map((m, i) => (
                <div key={i} className="grid gap-2 md:grid-cols-[2fr_1fr_1fr_auto]">
                  <input
                    className="rounded-lg border border-slate-300 p-2"
                    placeholder={`Milestone ${i + 1} title`}
                    value={m.title}
                    onChange={(e) => setM(i, { title: e.target.value })}
                  />
                  <input
                    className="rounded-lg border border-slate-300 p-2"
                    placeholder="Amount (BMT)"
                    inputMode="decimal"
                    value={m.amount}
                    onChange={(e) => setM(i, { amount: e.target.value })}
                  />
                  <input
                    type="datetime-local"
                    className="rounded-lg border border-slate-300 p-2"
                    value={m.deadline}
                    onChange={(e) => setM(i, { deadline: e.target.value })}
                  />
                  <Button
                    variant="ghost"
                    disabled={milestones.length === 1}
                    onClick={() => setMilestones(milestones.filter((_, j) => j !== i))}
                  >
                    Remove
                  </Button>
                </div>
              ))}
            </div>
            {milestones.length < MAX_MILESTONES && (
              <button
                type="button"
                className="mt-2 text-sm font-medium text-sky-700 hover:underline"
                onClick={() => setMilestones([...milestones, { title: "", amount: "", deadline: "" }])}
              >
                + Add milestone
              </button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={draft} disabled={busy !== null}>
              {busy === "draft" ? "AI is drafting…" : "Draft agreement with AI"}
            </Button>
            <span className="text-xs text-slate-500">
              The brief is sent to the AI provider through the BountyMind backend.
            </span>
          </div>
        </div>
      </Panel>

      <ErrorBox error={error} />

      {doc && (
        <>
          <IssuesPanel issues={issues} questions={questions} model={model} />
          <Panel
            kind="offchain"
            title="2. Review and edit the draft"
            actions={
              <Button variant="secondary" onClick={recheck} disabled={busy !== null}>
                {busy === "check" ? "Checking…" : "Re-run ambiguity check"}
              </Button>
            }
          >
            <Notice tone="info">
              This draft is not binding. After you create it, the freelancer reviews it; both of you must approve the
              exact same version before any funds move.
            </Notice>
            <div className="mt-4">
              <DocumentEditor doc={doc} onChange={(d) => { setDoc(d); setHash(null); }} allowFinancialEdits />
            </div>
          </Panel>
          <Panel kind="offchain" title="3. Create the agreement">
            <div className="space-y-3 text-sm">
              <div className="flex flex-wrap items-center gap-3">
                <Button variant="secondary" onClick={previewHash} disabled={busy !== null}>
                  Compute agreement hash locally
                </Button>
                {hash && <span className="break-all font-mono text-xs">SHA-256 {hash}</span>}
              </div>
              <p className="text-slate-600">
                Mode: <strong>{executionMode === "simulated" ? "Simulated — no real Solana transactions" : "Solana Devnet"}</strong>
              </p>
              <Button onClick={create} disabled={busy !== null}>
                {busy === "create" ? "Creating…" : "Create agreement (version 1)"}
              </Button>
            </div>
          </Panel>
        </>
      )}
    </div>
  );
}
