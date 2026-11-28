/**
 * Devnet transaction client. Builds BountyMind instructions (program.ts), has the connected
 * wallet sign and send them, waits for confirmation, then asks the backend to verify the
 * confirmed transaction. Success is only reported once the backend returns the verified state.
 */
import { Connection, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import type { WalletContextState } from "@solana/wallet-adapter-react";
import { api, type Agreement } from "./api";
import type { AgreementDocument } from "./agreement";
import {
  acceptIx,
  approveIx,
  cancelIx,
  claimIx,
  createAndFundIx,
  createAtaIdempotentIx,
  decodeEscrow,
  escrowAddresses,
  reclaimIx,
  rejectIx,
  submitIx,
  type EscrowRefs,
  type OnChainEscrow,
} from "./program";
import { PROGRAM_ID, TOKEN_MINT, devnetConfigProblem } from "./config";
import { describeProgramErrorCode, programErrorCodeFromError, programErrorCodeFromTxError } from "./programErrors";
import { BackendVerificationError } from "./txProof";

export function escrowRefs(doc: AgreementDocument): EscrowRefs {
  const problem = devnetConfigProblem();
  if (problem || !PROGRAM_ID || !TOKEN_MINT) throw new Error(problem ?? "devnet not configured");
  const mint = new PublicKey(doc.mint);
  if (!mint.equals(TOKEN_MINT)) {
    throw new Error("The agreement's token mint does not match the configured BountyMind test mint.");
  }
  return {
    programId: PROGRAM_ID,
    client: new PublicKey(doc.client_wallet),
    freelancer: new PublicKey(doc.freelancer_wallet),
    mint,
    agreementId: doc.agreement_id,
  };
}

/** Sign, send and confirm. Returns the signature only after "confirmed" with no error. */
export async function sendAndConfirm(
  connection: Connection,
  wallet: WalletContextState,
  instructions: TransactionInstruction[],
): Promise<string> {
  if (!wallet.publicKey) throw new Error("Connect your wallet first.");
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: wallet.publicKey, blockhash, lastValidBlockHeight }).add(...instructions);
  // Used only to translate BountyMind error codes into readable messages.
  const programId = PROGRAM_ID?.toBase58() ?? "";
  const ixProgramIds = instructions.map((ix) => ix.programId.toBase58());
  let signature: string;
  try {
    signature = await wallet.sendTransaction(tx, connection);
  } catch (e) {
    const readable = programId ? describeProgramErrorCode(programErrorCodeFromError(e, programId, ixProgramIds)) : null;
    if (readable) throw new Error(`The BountyMind program rejected this transaction: ${readable}`, { cause: e });
    throw e;
  }
  const result = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
  if (result.value.err) {
    const readable = programId
      ? describeProgramErrorCode(programErrorCodeFromTxError(result.value.err, programId, ixProgramIds))
      : null;
    throw new Error(
      `Transaction ${signature} failed on-chain: ${readable ?? JSON.stringify(result.value.err)}`,
    );
  }
  return signature;
}

export type ChainAction =
  | { kind: "create_and_fund"; doc: AgreementDocument; hash: string }
  | { kind: "accept_agreement"; doc: AgreementDocument; hash: string; version: number }
  | { kind: "cancel_before_accept"; doc: AgreementDocument }
  | { kind: "submit_milestone"; doc: AgreementDocument; index: number; contentHash: string }
  | { kind: "approve_milestone"; doc: AgreementDocument; index: number }
  | { kind: "reject_milestone"; doc: AgreementDocument; index: number; criterionIndex: number; reasonHash: string }
  | { kind: "claim_after_timeout"; doc: AgreementDocument; index: number }
  | { kind: "reclaim_expired"; doc: AgreementDocument; index: number };

export function buildInstructions(action: ChainAction, payer: PublicKey): TransactionInstruction[] {
  const r = escrowRefs(action.doc);
  switch (action.kind) {
    case "create_and_fund":
      return [
        createAndFundIx(r, {
          agreementId: action.doc.agreement_id,
          agreementHash: action.hash,
          version: action.doc.version,
          freelancer: r.freelancer,
          totalAmount: action.doc.total_amount,
          reviewWindowSecs: action.doc.review_window_secs,
          gracePeriodSecs: action.doc.grace_period_secs,
          revisionExtensionSecs: action.doc.revision_extension_secs,
          milestones: action.doc.milestones.map((m) => ({
            amount: m.amount,
            deadline: m.deadline,
            criteriaCount: m.acceptance_criteria.length,
          })),
        }),
      ];
    case "accept_agreement":
      return [acceptIx(r, action.hash, action.version)];
    case "cancel_before_accept":
      return [createAtaIdempotentIx(payer, r.client, r.mint), cancelIx(r)];
    case "submit_milestone":
      return [submitIx(r, action.index, action.contentHash)];
    case "approve_milestone":
      return [createAtaIdempotentIx(payer, r.freelancer, r.mint), approveIx(r, action.index)];
    case "reject_milestone":
      return [rejectIx(r, action.index, action.criterionIndex, action.reasonHash)];
    case "claim_after_timeout":
      return [createAtaIdempotentIx(payer, r.freelancer, r.mint), claimIx(r, action.index)];
    case "reclaim_expired":
      return [createAtaIdempotentIx(payer, r.client, r.mint), reclaimIx(r, action.index)];
  }
}

/** Full devnet flow: build → sign/send → confirm → backend verification. */
export async function runDevnetAction(
  connection: Connection,
  wallet: WalletContextState,
  token: string,
  agreementId: string,
  action: ChainAction,
): Promise<{ signature: string; agreement: Agreement }> {
  if (!wallet.publicKey) throw new Error("Connect your wallet first.");
  const ixs = buildInstructions(action, wallet.publicKey);
  const signature = await sendAndConfirm(connection, wallet, ixs);
  try {
    const agreement = await api.postTx(token, agreementId, signature);
    return { signature, agreement };
  } catch (e) {
    // Confirmed on-chain, but the backend did not verify/record it: keep the real signature so the
    // UI can link to it — clearly labelled as NOT verified, never as a success.
    throw new BackendVerificationError(signature, e);
  }
}

/** Fresh read of the escrow account straight from the chain (independent of the backend). */
export async function fetchOnChainEscrow(connection: Connection, doc: AgreementDocument): Promise<OnChainEscrow | null> {
  const r = escrowRefs(doc);
  const { escrow } = escrowAddresses(r);
  const info = await connection.getAccountInfo(escrow, "confirmed");
  if (!info) return null;
  if (!info.owner.equals(r.programId)) throw new Error("Escrow account is not owned by the BountyMind program.");
  return decodeEscrow(info.data);
}
