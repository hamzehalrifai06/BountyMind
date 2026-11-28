/**
 * Readable BountyMind program errors.
 *
 * PROGRAM_ERRORS mirrors the `errors` table of the deployed program's IDL
 * (src/idl/bountymind.json, Anchor 0.29 legacy format; BountyError in
 * programs/bountymind/src/lib.rs). tests/program/idl.test.mts fails if the two ever differ.
 *
 * Only custom codes raised by the BountyMind program itself are translated. A code is
 * attributed to BountyMind only when the failing instruction (or the failing "Program <id>"
 * log line) belongs to the configured program id, so token / associated-token program
 * errors in the same transaction are never mislabelled. No dependencies.
 */

export interface ProgramErrorInfo {
  code: number;
  name: string;
  msg: string;
}

export const PROGRAM_ERRORS: readonly ProgramErrorInfo[] = [
  { code: 6000, name: "Unauthorized", msg: "Signer is not authorized for this action" },
  { code: 6001, name: "SameParty", msg: "Client and freelancer must be different wallets" },
  { code: 6002, name: "InvalidFreelancer", msg: "Invalid freelancer address" },
  { code: 6003, name: "InvalidHash", msg: "Hash must not be empty" },
  { code: 6004, name: "InvalidVersion", msg: "Agreement version must be at least 1" },
  { code: 6005, name: "InvalidWindow", msg: "Time window out of allowed range" },
  { code: 6006, name: "InvalidMilestoneCount", msg: "Agreement must have between 1 and 5 milestones" },
  { code: 6007, name: "ZeroAmount", msg: "Milestone amount must be greater than zero" },
  { code: 6008, name: "DeadlineInPast", msg: "Milestone deadline must be in the future" },
  { code: 6009, name: "DeadlineTooFar", msg: "Milestone deadline is too far in the future" },
  { code: 6010, name: "InvalidCriteriaCount", msg: "Each milestone needs between 1 and 10 acceptance criteria" },
  { code: 6011, name: "AmountMismatch", msg: "Milestone amounts must sum exactly to the total" },
  { code: 6012, name: "Overflow", msg: "Arithmetic overflow" },
  { code: 6013, name: "InvalidMint", msg: "Token mint is not the allowed BountyMind Devnet test mint" },
  { code: 6014, name: "InvalidEscrowStatus", msg: "Escrow is not in the required status" },
  { code: 6015, name: "InvalidMilestoneIndex", msg: "Milestone index out of range" },
  { code: 6016, name: "InvalidMilestoneState", msg: "Milestone is not in the required state" },
  { code: 6017, name: "HashMismatch", msg: "Agreement hash does not match" },
  { code: 6018, name: "VersionMismatch", msg: "Agreement version does not match" },
  { code: 6019, name: "ReviewWindowClosed", msg: "Review window has closed" },
  { code: 6020, name: "ReviewWindowOpen", msg: "Review window is still open" },
  { code: 6021, name: "ReclaimTooEarly", msg: "Deadline plus grace period has not passed" },
  { code: 6022, name: "InvalidCriterion", msg: "Invalid acceptance criterion index" },
  { code: 6023, name: "InvalidRecipient", msg: "Recipient token account is not owned by the expected party" },
  { code: 6024, name: "VaultInsufficient", msg: "Vault balance is insufficient" },
];

export function lookupProgramError(code: number): ProgramErrorInfo | null {
  return PROGRAM_ERRORS.find((e) => e.code === code) ?? null;
}

/** All strings reachable from an error: message, logs, wrapped errors (wallet adapters wrap). */
function collectText(e: unknown, depth = 0): string[] {
  if (e == null || depth > 4) return [];
  if (typeof e === "string") return [e];
  if (typeof e !== "object") return [String(e)];
  const o = e as Record<string, unknown>;
  const out: string[] = [];
  for (const key of ["message", "transactionMessage"]) {
    if (typeof o[key] === "string") out.push(o[key] as string);
  }
  for (const key of ["logs", "transactionLogs"]) {
    const v = o[key];
    if (Array.isArray(v)) out.push(...v.filter((l): l is string => typeof l === "string"));
  }
  for (const key of ["error", "cause"]) out.push(...collectText(o[key], depth + 1));
  return out;
}

/**
 * The BountyMind error code carried by a send/simulate error, or null.
 * - "Program <programId> failed: custom program error: 0x…" (simulation logs)
 * - "Error processing Instruction <i>: custom program error: 0x…" where instruction i
 *   targets programId (preflight message)
 */
export function programErrorCodeFromError(e: unknown, programId: string, ixProgramIds: readonly string[]): number | null {
  for (const text of collectText(e)) {
    const byLog = new RegExp(`Program ${programId} failed: custom program error: 0x([0-9a-fA-F]+)`).exec(text);
    if (byLog) return parseInt(byLog[1], 16);
    const byIx = /Error processing Instruction (\d+): custom program error: 0x([0-9a-fA-F]+)/.exec(text);
    if (byIx && ixProgramIds[Number(byIx[1])] === programId) return parseInt(byIx[2], 16);
  }
  return null;
}

/** The BountyMind error code in a confirmed transaction's `err` ({InstructionError:[i,{Custom:n}]}), or null. */
export function programErrorCodeFromTxError(err: unknown, programId: string, ixProgramIds: readonly string[]): number | null {
  if (typeof err !== "object" || err === null) return null;
  const ie = (err as { InstructionError?: unknown }).InstructionError;
  if (!Array.isArray(ie) || ie.length !== 2 || typeof ie[0] !== "number") return null;
  const detail = ie[1] as { Custom?: unknown } | null;
  if (typeof detail !== "object" || detail === null || typeof detail.Custom !== "number") return null;
  return ixProgramIds[ie[0]] === programId ? detail.Custom : null;
}

/** "Review window is still open (ReviewWindowOpen, 6020)" for a known code, else null. */
export function describeProgramErrorCode(code: number | null): string | null {
  if (code === null) return null;
  const info = lookupProgramError(code);
  return info ? `${info.msg} (${info.name}, ${info.code})` : null;
}
