/**
 * Display-only helpers: where an agreement stands and who has to act next.
 * These mirror the visible state for the UI; they never decide anything. The backend and the
 * program (or the simulator) remain the only authority on what is allowed.
 */
import type { Agreement, EscrowMilestoneMirror } from "./api";

export type Role = "client" | "freelancer";

export const STAGES = ["Draft", "Approved", "Funded", "Accepted", "Complete"] as const;
export type Stage = (typeof STAGES)[number];

/** Index into STAGES of the stage the agreement has reached (-1 when cancelled). */
export function stageIndex(a: Agreement): number {
  const e = a.escrow;
  if (e?.status === "Cancelled") return -1;
  if (e?.status === "Completed") return 4;
  if (e?.status === "Active") return 3;
  if (e?.status === "AwaitingAcceptance") return 2;
  if (a.status === "ready_to_fund") return 1;
  return 0;
}

export function roleOf(a: Agreement, wallet: string): Role | null {
  if (wallet === a.client_wallet) return "client";
  if (wallet === a.freelancer_wallet) return "freelancer";
  return null;
}

export type Bucket = "action" | "waiting" | "active" | "closed";

export interface NextStep {
  bucket: Bucket;
  /** Short line shown on the dashboard and in the "next step" card. */
  text: string;
}

function reviewEnd(a: Agreement, m: EscrowMilestoneMirror) {
  return m.submitted_at + (a.escrow?.review_window_secs ?? 0);
}
function reclaimAfter(a: Agreement, m: EscrowMilestoneMirror) {
  return m.deadline + (a.escrow?.grace_period_secs ?? 0);
}

/** What the viewer should do next, from their point of view. `now` is unix seconds. */
export function nextStep(a: Agreement, role: Role | null, now: number): NextStep {
  const e = a.escrow;
  const current = a.versions.find((v) => v.version === a.current_version);
  if (!role) return { bucket: "waiting", text: "You are not a party to this agreement." };

  if (!e) {
    if (a.status === "draft") {
      const mine = current?.approvals[role];
      const theirs = current?.approvals[role === "client" ? "freelancer" : "client"];
      if (!mine) return { bucket: "action", text: `Review and approve version ${a.current_version}` };
      if (!theirs) return { bucket: "waiting", text: `Waiting for the ${role === "client" ? "freelancer" : "client"} to approve` };
    }
    if (a.status === "ready_to_fund") {
      return role === "client"
        ? { bucket: "action", text: "Both approved — fund the escrow" }
        : { bucket: "waiting", text: "Waiting for the client to fund the escrow" };
    }
    return { bucket: "waiting", text: "Waiting for approvals" };
  }

  if (e.status === "Cancelled") return { bucket: "closed", text: "Cancelled before acceptance — deposit refunded" };
  if (e.status === "Completed") return { bucket: "closed", text: "Complete — every milestone is settled" };
  if (e.status === "AwaitingAcceptance") {
    return role === "freelancer"
      ? { bucket: "action", text: "Funded — verify and accept the agreement" }
      : { bucket: "waiting", text: "Funded — waiting for the freelancer to accept" };
  }

  // Active
  const ms = e.milestones;
  if (role === "client") {
    const review = ms.find((m) => m.status === "Submitted" && now <= reviewEnd(a, m));
    if (review) return { bucket: "action", text: `Review milestone ${review.index + 1}` };
    const reclaim = ms.find((m) => m.status === "Pending" && now > reclaimAfter(a, m));
    if (reclaim) return { bucket: "action", text: `Milestone ${reclaim.index + 1} is overdue — you may reclaim it` };
    if (ms.some((m) => m.status === "Submitted")) return { bucket: "waiting", text: "Review window closed — the freelancer may claim" };
    return { bucket: "active", text: "Work in progress" };
  }
  const claim = ms.find((m) => m.status === "Submitted" && now > reviewEnd(a, m));
  if (claim) return { bucket: "action", text: `Client did not respond — claim milestone ${claim.index + 1}` };
  const revise = ms.find((m) => m.status === "Pending" && m.rejection_count > 0);
  if (revise) return { bucket: "action", text: `Revise and resubmit milestone ${revise.index + 1}` };
  const todo = ms.find((m) => m.status === "Pending");
  if (todo) return { bucket: "action", text: `Submit milestone ${todo.index + 1}` };
  if (ms.some((m) => m.status === "Submitted")) return { bucket: "waiting", text: "Waiting for the client's review" };
  return { bucket: "active", text: "No open milestones" };
}

/** Sum of milestone amounts in a given state (base units as bigint). */
export function sumBy(a: Agreement, status: EscrowMilestoneMirror["status"]): bigint {
  return (a.escrow?.milestones ?? []).filter((m) => m.status === status).reduce((t, m) => t + BigInt(m.amount), 0n);
}
