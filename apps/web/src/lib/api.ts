/**
 * Typed client for the BountyMind API (docs/api.md is the contract).
 * Responses are parsed with parseStrictJson so number rules match the backend.
 */
import { API_URL } from "./config";
import { parseStrictJson } from "./canonical";
import type { AgreementDocument, TimingMode } from "./agreement";
import type { InstructionName } from "./program";

// ---- Types (mirror docs/api.md) ----------------------------------------------------------

export type ExecutionMode = "devnet" | "simulated";
export type AgreementStatus = "draft" | "ready_to_fund" | "funded";
export type EscrowStatusName = "AwaitingAcceptance" | "Active" | "Completed" | "Cancelled";
export type MilestoneStatusName = "Pending" | "Submitted" | "Paid" | "Refunded" | "Disputed";

export interface Issue {
  field: string;
  severity: "low" | "medium" | "high";
  problem: string;
  question: string;
}

export interface AgreementVersion {
  version: number;
  hash: string;
  canonical: string;
  document: AgreementDocument;
  created_by: string;
  created_at: number;
  approvals: { client: boolean; freelancer: boolean };
}

export interface EscrowMilestoneMirror {
  index: number;
  amount: string;
  deadline: number;
  status: MilestoneStatusName;
  criteria_count: number;
  submitted_at: number;
  submission_hash: string;
  rejection_count: number;
  rejected_criterion: number;
  rejection_reason_hash: string;
}

export interface EscrowMirror {
  source: ExecutionMode;
  synced_at: number;
  vault_balance: string | null;
  status: EscrowStatusName;
  agreement_hash: string;
  version: number;
  total_amount: string;
  review_window_secs: number;
  grace_period_secs: number;
  revision_extension_secs: number;
  created_at: number;
  accepted_at: number;
  milestones: EscrowMilestoneMirror[];
}

export interface TransactionRecord {
  signature: string | null;
  instruction: InstructionName | string;
  simulated: boolean;
  milestone_index: number | null;
  at: number;
  explorer_url: string | null;
}

export interface Submission {
  id: string;
  milestone_index: number;
  links: string[];
  notes: string;
  content_hash: string;
  created_at: number;
  onchain: boolean;
}

export interface Rejection {
  id: string;
  milestone_index: number;
  criterion_id: string;
  criterion_index: number;
  explanation: string;
  reason_hash: string;
  created_at: number;
  onchain: boolean;
}

export type Verdict = "likely_met" | "not_met" | "unable_to_verify";

export interface AdvisoryReport {
  submission_id: string;
  generated_at: number;
  model: string;
  evidence: { url: string; kind: string; fetched: boolean; error: string | null }[];
  criteria: { criterion_id: string; verdict: Verdict; reasoning: string; evidence_urls: string[] }[];
  disclaimer: string;
}

export interface Agreement {
  id: string;
  execution_mode: ExecutionMode;
  status: AgreementStatus;
  client_wallet: string;
  freelancer_wallet: string;
  current_version: number;
  funded_version: number | null;
  versions: AgreementVersion[];
  escrow: EscrowMirror | null;
  transactions: TransactionRecord[];
  submissions: Submission[];
  rejections: Rejection[];
  advisories: { submission_id: string; report: AdvisoryReport }[];
  chain: { program_id: string; mint: string; escrow_pda: string | null; vault: string | null };
  /** Audit trail of data restored after a database loss; empty for normal agreements. */
  recovery?: { kind: string; detail: Record<string, unknown>; created_at: number }[];
}

export interface DraftRequest {
  brief: string;
  client_wallet: string;
  freelancer_wallet: string;
  timing_mode: TimingMode;
  milestones: { title: string; amount: string; deadline: number }[];
}

export interface DraftResponse {
  document: AgreementDocument;
  issues: Issue[];
  questions: string[];
  model: string;
}

export interface SimulateRequest {
  action: InstructionName;
  milestone_index?: number;
  submission_id?: string;
  rejection_id?: string;
}

// ---- Transport -----------------------------------------------------------------------------

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(method: "GET" | "POST", path: string, token?: string | null, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers["Authorization"] = `Bearer ${token}`;
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "network_error", `Cannot reach the BountyMind API at ${API_URL}.`);
  }
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = parseStrictJson(text);
    } catch {
      throw new ApiError(res.status, "invalid_response", "The API returned a response that could not be parsed.");
    }
  }
  if (!res.ok) {
    const detail = (data as { detail?: unknown } | null)?.detail;
    if (detail && typeof detail === "object" && !Array.isArray(detail)) {
      const d = detail as { code?: string; message?: string };
      throw new ApiError(res.status, d.code ?? "error", d.message ?? `Request failed (${res.status})`);
    }
    if (Array.isArray(detail)) {
      // FastAPI request-schema errors (422)
      const msg = detail
        .map((e: { loc?: unknown[]; msg?: string }) => `${(e.loc ?? []).join(".")}: ${e.msg ?? "invalid"}`)
        .join("; ");
      throw new ApiError(res.status, "validation_error", msg || "Invalid request");
    }
    throw new ApiError(res.status, "error", typeof detail === "string" ? detail : `Request failed (${res.status})`);
  }
  return data as T;
}

// ---- Endpoints -----------------------------------------------------------------------------

export const api = {
  health: () =>
    request<{
      status: string;
      network: string;
      config_problems: string[];
      ai_provider: string;
      local_demo: boolean;
      demo_identities: { client: string; freelancer: string } | null;
    }>("GET", "/health"),
  /** LOCAL DEMO ONLY: no-wallet session for a fixed placeholder identity (simulated agreements only). */
  demoLogin: (role: "client" | "freelancer") =>
    request<{ access_token: string; expires_at: string | number; wallet: string; role: string; demo: true }>(
      "POST",
      "/auth/demo",
      null,
      { role },
    ),

  nonce: (wallet: string) =>
    request<{ nonce: string; message: string; expires_at: string | number }>("POST", "/auth/nonce", null, { wallet }),
  verify: (wallet: string, message: string, signature: string) =>
    request<{ access_token: string; token_type: string; expires_at: string | number }>("POST", "/auth/verify", null, {
      wallet,
      message,
      signature,
    }),

  draft: (token: string, body: DraftRequest) => request<DraftResponse>("POST", "/ai/draft", token, body),
  check: (token: string, document: AgreementDocument) =>
    request<{ issues: Issue[] }>("POST", "/ai/check", token, { document }),

  createAgreement: (token: string, document: AgreementDocument, execution_mode: ExecutionMode) =>
    request<Agreement>("POST", "/agreements", token, { document, execution_mode }),
  listAgreements: (token: string) => request<Agreement[]>("GET", "/agreements", token),
  getAgreement: (token: string, id: string) =>
    request<Agreement>("GET", `/agreements/${encodeURIComponent(id)}`, token),
  proposeVersion: (token: string, id: string, document: AgreementDocument) =>
    request<Agreement>("POST", `/agreements/${encodeURIComponent(id)}/versions`, token, { document }),
  approve: (token: string, id: string, version: number, hash: string, signature: string) =>
    request<Agreement>("POST", `/agreements/${encodeURIComponent(id)}/approve`, token, { version, hash, signature }),
  postTx: (token: string, id: string, signature: string) =>
    request<Agreement>("POST", `/agreements/${encodeURIComponent(id)}/tx`, token, { signature }),
  sync: (token: string, id: string) => request<Agreement>("POST", `/agreements/${encodeURIComponent(id)}/sync`, token),
  simulate: (token: string, id: string, body: SimulateRequest) =>
    request<Agreement>("POST", `/agreements/${encodeURIComponent(id)}/simulate`, token, body),

  submit: (token: string, id: string, index: number, links: string[], notes: string) =>
    request<{ submission_id: string; content_hash: string }>(
      "POST",
      `/agreements/${encodeURIComponent(id)}/milestones/${index}/submissions`,
      token,
      { links, notes },
    ),
  reject: (token: string, id: string, index: number, criterion_id: string, explanation: string) =>
    request<{ rejection_id: string; reason_hash: string; criterion_index: number }>(
      "POST",
      `/agreements/${encodeURIComponent(id)}/milestones/${index}/rejections`,
      token,
      { criterion_id, explanation },
    ),
  advisory: (token: string, submissionId: string) =>
    request<AdvisoryReport>("POST", `/submissions/${encodeURIComponent(submissionId)}/advisory`, token),
};

/** Exact message both parties sign to approve a version (docs/api.md). */
export function approvalMessage(agreementId: string, version: number, hash: string): string {
  return [
    "BountyMind agreement approval",
    `Agreement: ${agreementId}`,
    `Version: ${version}`,
    `Hash: ${hash}`,
    "Network: devnet",
  ].join("\n");
}

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) return `${e.message}${e.code && e.code !== "error" ? ` (${e.code})` : ""}`;
  if (e instanceof Error) return e.message;
  return String(e);
}
