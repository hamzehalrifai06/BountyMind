/**
 * Agreement ↔ on-chain escrow integrity (R2-a) and funded-but-unrecorded detection (R1).
 *
 * Pure logic, no React and no RPC of its own: the account fetch is injected, so the rules can be
 * tested with `node --test`. The UI (components/agreement/IntegrityPanel.tsx) only renders what
 * these functions decide.
 *
 * Three outcomes, never conflated:
 *   verified     every check below passed against a fresh on-chain read
 *   mismatch     the chain was read and something differs (or the escrow is missing/foreign)
 *   unavailable  the chain could not be read; NOTHING is claimed either way
 */
import type { AgreementDocument } from "./agreement";
import type { EscrowMirror } from "./api";
import type { OnChainEscrow } from "./program";

export type IntegrityStatus = "verified" | "mismatch" | "unavailable";

export interface IntegrityCheck {
  label: string;
  ok: boolean;
  detail?: string;
}

export interface IntegrityResult {
  status: IntegrityStatus;
  checks: IntegrityCheck[];
  /** One-line reason for "mismatch" / "unavailable". */
  reason?: string;
}

/** Raw account as returned by the RPC (owner as base58, data bytes). */
export interface RawAccount {
  owner: string;
  data: Uint8Array;
}

export type EscrowRead =
  | { kind: "found"; escrow: OnChainEscrow }
  | { kind: "missing" }
  | { kind: "invalid"; reason: string }
  | { kind: "unavailable"; reason: string };

/**
 * Read the escrow account through an injected fetcher and classify the outcome.
 * A thrown fetch (network/RPC) is "unavailable"; a foreign owner or undecodable data is "invalid"
 * (a definite problem, not a connectivity issue).
 */
export async function readEscrowAccount(
  fetchAccount: () => Promise<RawAccount | null>,
  programId: string,
  decode: (data: Uint8Array) => OnChainEscrow, // program.decodeEscrow (injected: keeps this module dependency-free)
): Promise<EscrowRead> {
  let account: RawAccount | null;
  try {
    account = await fetchAccount();
  } catch (e) {
    return { kind: "unavailable", reason: e instanceof Error ? e.message : String(e) };
  }
  if (!account) return { kind: "missing" };
  if (account.owner !== programId) return { kind: "invalid", reason: "the escrow address holds an account not owned by the BountyMind program" };
  try {
    return { kind: "found", escrow: decode(account.data) };
  } catch (e) {
    return { kind: "invalid", reason: `the escrow account cannot be decoded (${e instanceof Error ? e.message : String(e)})` };
  }
}

const hex16 = (uuid: string) => uuid.replace(/-/g, "").toLowerCase();

/**
 * On-chain milestone deadline rule (programs/bountymind/src/lib.rs, reject_milestone): a first
 * rejection may only EXTEND the deadline (to at least now + revision_extension_secs). It is never
 * shortened, and it never changes without a recorded rejection.
 */
export function deadlineConsistent(agreed: number, onchain: number, rejectionCount: number): boolean {
  if (onchain === agreed) return true;
  return onchain > agreed && rejectionCount >= 1;
}

export interface CompareInput {
  doc: AgreementDocument;
  /** Hash stored by the backend for this version. */
  storedHash: string;
  /**
   * Hash recomputed in this browser from `doc`. `null` = computed but it did not reproduce the
   * stored hash / canonical bytes (a definite mismatch). `undefined` = not computed yet.
   */
  localHash: string | null | undefined;
  read: EscrowRead;
  /** The configured BountyMind test mint, if known. */
  expectedMint: string | null;
}

/** Compare a fresh on-chain read with the agreement version the user is looking at. */
export function compareAgreementWithEscrow({ doc, storedHash, localHash, read, expectedMint }: CompareInput): IntegrityResult {
  const checks: IntegrityCheck[] = [];
  const add = (label: string, ok: boolean, detail?: string) => checks.push({ label, ok, detail });

  // Browser-side fingerprint first: a definite local failure is a mismatch even if RPC is down.
  if (localHash === null) {
    add("Agreement fingerprint recomputed in this browser", false, "does not reproduce the stored hash");
    return { status: "mismatch", checks, reason: "The agreement shown here does not hash to its recorded fingerprint." };
  }

  if (read.kind === "unavailable") {
    return { status: "unavailable", checks, reason: `Solana Devnet could not be reached: ${read.reason}` };
  }
  if (localHash === undefined) {
    return { status: "unavailable", checks, reason: "The agreement fingerprint is still being computed in this browser." };
  }
  add("Agreement fingerprint recomputed in this browser", localHash === storedHash, localHash);

  if (read.kind === "missing") {
    add("Escrow account exists on-chain", false, "not found");
    return { status: "mismatch", checks, reason: "The backend says this agreement is funded, but no escrow exists on-chain." };
  }
  if (read.kind === "invalid") {
    add("Escrow account is a valid BountyMind escrow", false, read.reason);
    return { status: "mismatch", checks, reason: read.reason };
  }

  const e = read.escrow;
  add("Agreement hash matches on-chain", e.agreementHash === localHash, `${e.agreementHash.slice(0, 16)}… vs ${localHash.slice(0, 16)}…`);
  add("Agreement version matches on-chain", e.version === doc.version, `on-chain v${e.version}, shown v${doc.version}`);
  add("Client wallet matches on-chain", e.client === doc.client_wallet);
  add("Freelancer wallet matches on-chain", e.freelancer === doc.freelancer_wallet);
  add("Token mint matches on-chain", e.mint === doc.mint);
  if (expectedMint) add("Token mint is the configured BountyMind test mint", e.mint === expectedMint);
  add("Agreement id matches on-chain", e.agreementId === hex16(doc.agreement_id));
  add("Total amount matches on-chain", e.totalAmount === doc.total_amount, `${e.totalAmount} vs ${doc.total_amount}`);
  add(
    "Review, grace and revision windows match on-chain",
    e.reviewWindowSecs === doc.review_window_secs &&
      e.gracePeriodSecs === doc.grace_period_secs &&
      e.revisionExtensionSecs === doc.revision_extension_secs,
  );
  add("Milestone count matches on-chain", e.milestones.length === doc.milestones.length, `${e.milestones.length} vs ${doc.milestones.length}`);
  doc.milestones.forEach((m, i) => {
    const o = e.milestones[i];
    if (!o) return;
    add(`Milestone ${i + 1}: amount matches`, o.amount === m.amount, `${o.amount} vs ${m.amount}`);
    add(`Milestone ${i + 1}: criteria count matches`, o.criteriaCount === m.acceptance_criteria.length);
    add(
      `Milestone ${i + 1}: deadline consistent${o.deadline !== m.deadline ? " (extended after a rejection)" : ""}`,
      deadlineConsistent(m.deadline, o.deadline, o.rejectionCount),
      `on-chain ${o.deadline}, agreed ${m.deadline}, rejections ${o.rejectionCount}`,
    );
  });

  const failed = checks.filter((c) => !c.ok);
  return failed.length === 0
    ? { status: "verified", checks }
    : { status: "mismatch", checks, reason: `${failed.length} check(s) failed: ${failed.map((c) => c.label).join("; ")}` };
}

export interface PartyCheck {
  ok: boolean;
  message?: string;
}

/**
 * The wallet that will sign transactions must be the party the user is acting as. Signing with
 * another wallet would be rejected by the program; we stop it before the wallet prompt.
 */
export function checkSigningWallet(
  doc: AgreementDocument,
  role: "client" | "freelancer" | null,
  sessionWallet: string,
  connectedWallet: string | null,
): PartyCheck {
  if (!role) return { ok: false, message: "You are not a party to this agreement." };
  const expected = role === "client" ? doc.client_wallet : doc.freelancer_wallet;
  if (sessionWallet !== expected) return { ok: false, message: `The signed-in wallet is not this agreement's ${role}.` };
  if (!connectedWallet) return { ok: false, message: "Connect your wallet to sign Devnet transactions." };
  if (connectedWallet !== expected) {
    return { ok: false, message: `The connected wallet is not this agreement's ${role}. Switch to ${expected.slice(0, 4)}…${expected.slice(-4)}.` };
  }
  return { ok: true };
}

/** Escrow actions may run only when integrity is verified (unavailable: the chain itself is unusable). */
export function escrowActionsAllowed(status: IntegrityStatus | "pending" | "not_applicable"): boolean {
  return status === "verified" || status === "not_applicable";
}

export interface GateInput {
  simulated: boolean;
  /** The backend recorded a funded version. */
  fundedOnRecord: boolean;
  /** Result of the latest on-chain comparison (funded agreements), if any. */
  integrityStatus: IntegrityStatus | null;
  /** Latest raw escrow read, if any (used to detect funding the backend has not recorded). */
  read: EscrowRead | null;
  partyOk: boolean;
}

export interface Gate {
  integrityGate: IntegrityStatus | "pending" | "not_applicable";
  /** An escrow exists on-chain but the backend has no funded version: offer recovery, freeze edits. */
  unrecordedOnchain: boolean;
  /** Whether Devnet escrow actions (fund, accept, cancel, milestone actions) may be offered. */
  chainActionsAllowed: boolean;
}

/** Single place deciding what the agreement page may offer. Local Demo / simulated: unchanged. */
export function escrowGate({ simulated, fundedOnRecord, integrityStatus, read, partyOk }: GateInput): Gate {
  if (simulated) return { integrityGate: "not_applicable", unrecordedOnchain: false, chainActionsAllowed: true };
  const integrityGate = !fundedOnRecord ? "not_applicable" : (integrityStatus ?? "pending");
  const unrecordedOnchain = !fundedOnRecord && read?.kind === "found";
  return {
    integrityGate,
    unrecordedOnchain,
    chainActionsAllowed: escrowActionsAllowed(integrityGate) && partyOk && !unrecordedOnchain,
  };
}

/**
 * True when a fresh chain read shows escrow progress the backend has not recorded yet, e.g. a
 * transaction that confirmed on-chain while the backend could not verify it. Action buttons are
 * driven by the recorded state, so the UI must offer a re-sync (POST /sync) instead of silently
 * hiding actions such as "Approve". Only definite differences count; an unavailable read is false.
 */
export function mirrorBehindChain(mirror: EscrowMirror | null, read: EscrowRead | null): boolean {
  if (!mirror || read?.kind !== "found") return false;
  const chain = read.escrow;
  if (chain.status !== mirror.status) return true;
  return chain.milestones.some((m, i) => {
    const rec = mirror.milestones[i];
    return (
      !rec ||
      rec.status !== m.status ||
      rec.submitted_at !== m.submittedAt ||
      rec.submission_hash !== m.submissionHash ||
      rec.rejection_count !== m.rejectionCount
    );
  });
}

/** Human explanations for backend integrity/recovery error codes (R1/R2-b). */
export const INTEGRITY_ERROR_TEXT: Record<string, string> = {
  escrow_exists: "An escrow already exists on-chain for this agreement, so it can no longer be changed or re-approved. Record the funding instead.",
  funded_version_unapproved: "The on-chain escrow funds a version that both parties have not approved. It cannot be recorded.",
  agreement_hash_mismatch: "The on-chain escrow's agreement fingerprint does not match the recorded agreement.",
  agreement_version_mismatch: "The on-chain escrow commits to an agreement version that does not match the record.",
  escrow_mismatch: "The on-chain escrow belongs to different parties, mint or agreement.",
  escrow_wrong_owner: "The escrow address holds an account not owned by the BountyMind program.",
  escrow_decode_failed: "The escrow account could not be decoded.",
  not_funded: "No escrow exists on-chain for this agreement yet.",
  chain_unavailable: "Solana Devnet could not be reached. Nothing was changed; try again shortly.",
  tx_not_confirmed: "The transaction is not confirmed yet. Wait a moment and try again.",
};

export function describeIntegrityError(code: string | undefined): string | null {
  return code ? (INTEGRITY_ERROR_TEXT[code] ?? null) : null;
}
