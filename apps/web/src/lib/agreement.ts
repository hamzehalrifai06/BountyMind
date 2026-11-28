/**
 * Agreement document schema v1 — TypeScript mirror of apps/api/app/schemas/agreement.py.
 * The backend is authoritative for validation; this file gives the UI the same types
 * and the timing presets. Amounts are integer strings in base units (6 decimals).
 */

export const MAX_MILESTONES = 5;
export const TOKEN_DECIMALS = 6;
export const TOKEN_LABEL = "BMT (BountyMind Devnet test token — no real value)";

export type TimingMode = "standard" | "demo";

export const TIMING_PRESETS: Record<
  TimingMode,
  { review_window_secs: number; grace_period_secs: number; revision_extension_secs: number }
> = {
  standard: { review_window_secs: 96 * 3600, grace_period_secs: 72 * 3600, revision_extension_secs: 72 * 3600 },
  demo: { review_window_secs: 120, grace_period_secs: 120, revision_extension_secs: 120 },
};

export const DEMO_MODE_LABEL = "DEMO MODE — shortened Devnet time windows";

export interface AcceptanceCriterion {
  id: string; // "m{milestone}-c{n}"
  text: string;
}

export interface Milestone {
  index: number;
  title: string;
  description: string;
  amount: string; // integer string, base units
  deadline: number; // unix seconds
  deliverables: string[];
  acceptance_criteria: AcceptanceCriterion[];
}

export interface AgreementDocument {
  schema_version: "1";
  agreement_id: string; // UUID v4, also the escrow PDA seed
  version: number;
  network: "devnet";
  title: string;
  summary: string;
  client_wallet: string;
  freelancer_wallet: string;
  mint: string;
  decimals: 6;
  total_amount: string;
  timing_mode: TimingMode;
  review_window_secs: number;
  grace_period_secs: number;
  revision_extension_secs: number;
  scope: string[];
  exclusions: string[];
  milestones: Milestone[];
}

/** Format integer base units as a decimal string without floating point. */
export function formatAmount(baseUnits: string, decimals = TOKEN_DECIMALS): string {
  const padded = baseUnits.padStart(decimals + 1, "0");
  const whole = padded.slice(0, -decimals);
  const frac = padded.slice(-decimals).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

/** Parse a user-entered decimal amount into integer base units, or null if invalid. */
export function parseAmount(input: string, decimals = TOKEN_DECIMALS): string | null {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(input.trim());
  if (!m || (m[2] && m[2].length > decimals)) return null;
  const units = (m[1] + (m[2] ?? "").padEnd(decimals, "0")).replace(/^0+(?=\d)/, "");
  return /^0+$/.test(units) ? null : units;
}
