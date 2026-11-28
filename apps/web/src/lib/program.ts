/**
 * Binary layout of the BountyMind Anchor program (programs/bountymind/src/lib.rs).
 *
 * Instructions are encoded by hand (Anchor discriminator + Borsh arguments) instead of through
 * the Anchor TS client, so the frontend does not depend on a specific Anchor IDL format.
 * The Python twin is apps/api/app/solana/layout.py; both are checked against
 * packages/shared/program-vectors.json. Discriminators = sha256("global:<name>")[0..8].
 */
import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";

export const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

export const DISCRIMINATORS = {
  create_and_fund: [81, 241, 83, 179, 19, 203, 167, 64],
  accept_agreement: [69, 99, 1, 250, 152, 135, 196, 160],
  cancel_before_accept: [47, 176, 81, 105, 209, 224, 143, 124],
  submit_milestone: [35, 96, 220, 215, 102, 83, 139, 52],
  approve_milestone: [145, 85, 92, 60, 50, 130, 219, 106],
  reject_milestone: [243, 48, 66, 165, 237, 41, 116, 249],
  claim_after_timeout: [90, 0, 225, 186, 150, 114, 231, 76],
  reclaim_expired: [125, 185, 48, 75, 0, 71, 93, 98],
} as const;
export type InstructionName = keyof typeof DISCRIMINATORS;

export const ESCROW_ACCOUNT_DISCRIMINATOR = [31, 213, 123, 187, 186, 22, 218, 155];
export const ESCROW_ACCOUNT_SIZE = 665;
export const MILESTONE_SIZE = 92;

export const ESCROW_STATUSES = ["AwaitingAcceptance", "Active", "Completed", "Cancelled"] as const;
export const MILESTONE_STATUSES = ["Pending", "Submitted", "Paid", "Refunded", "Disputed"] as const;
export type EscrowStatus = (typeof ESCROW_STATUSES)[number];
export type MilestoneStatus = (typeof MILESTONE_STATUSES)[number];

// ---- Borsh writer -------------------------------------------------------------------------

class Writer {
  private parts: number[] = [];
  bytes(b: ArrayLike<number>) {
    for (let i = 0; i < b.length; i++) this.parts.push(b[i]);
    return this;
  }
  u8(v: number) {
    if (!Number.isInteger(v) || v < 0 || v > 255) throw new RangeError(`u8 out of range: ${v}`);
    this.parts.push(v);
    return this;
  }
  u16(v: number) {
    if (!Number.isInteger(v) || v < 0 || v > 0xffff) throw new RangeError(`u16 out of range: ${v}`);
    this.parts.push(v & 0xff, v >> 8);
    return this;
  }
  u32(v: number) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v, true);
    return this.bytes(b);
  }
  u64(v: bigint | string) {
    const n = BigInt(v);
    if (n < 0n || n > 0xffffffffffffffffn) throw new RangeError(`u64 out of range: ${v}`);
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, n, true);
    return this.bytes(b);
  }
  i64(v: bigint | number) {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigInt64(0, BigInt(v), true);
    return this.bytes(b);
  }
  fixed(b: Uint8Array, len: number) {
    if (b.length !== len) throw new RangeError(`expected ${len} bytes, got ${b.length}`);
    return this.bytes(b);
  }
  done(): Uint8Array {
    return Uint8Array.from(this.parts);
  }
}

// ---- Helpers ------------------------------------------------------------------------------

export function hexToBytes(hex: string): Uint8Array {
  if (!/^([0-9a-f]{2})*$/i.test(hex)) throw new Error("invalid hex");
  return Uint8Array.from(hex.match(/../g)?.map((h) => parseInt(h, 16)) ?? []);
}

export function bytesToHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** UUID string -> 16 bytes (RFC 4122 byte order), the on-chain agreement_id and PDA seed. */
export function uuidToBytes(uuid: string): Uint8Array {
  const hex = uuid.replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error("invalid agreement id");
  return hexToBytes(hex);
}

export function findEscrowPda(programId: PublicKey, client: PublicKey, agreementId: string): PublicKey {
  return PublicKey.findProgramAddressSync(
    [new TextEncoder().encode("escrow"), client.toBytes(), uuidToBytes(agreementId)],
    programId,
  )[0];
}

export function findAta(owner: PublicKey, mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [owner.toBytes(), TOKEN_PROGRAM_ID.toBytes(), mint.toBytes()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  )[0];
}

/** Idempotent ATA creation (so a payout destination exists before approve/claim/reclaim). */
export function createAtaIdempotentIx(payer: PublicKey, owner: PublicKey, mint: PublicKey) {
  return new TransactionInstruction({
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: findAta(owner, mint), isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
  });
}

// ---- Instruction data ---------------------------------------------------------------------

export interface CreateArgs {
  agreementId: string; // uuid
  agreementHash: string; // hex sha256
  version: number;
  freelancer: PublicKey;
  totalAmount: string; // base units
  reviewWindowSecs: number;
  gracePeriodSecs: number;
  revisionExtensionSecs: number;
  milestones: { amount: string; deadline: number; criteriaCount: number }[];
}

export function encodeCreateAndFund(a: CreateArgs): Uint8Array {
  const w = new Writer()
    .bytes(DISCRIMINATORS.create_and_fund)
    .fixed(uuidToBytes(a.agreementId), 16)
    .fixed(hexToBytes(a.agreementHash), 32)
    .u16(a.version)
    .fixed(a.freelancer.toBytes(), 32)
    .u64(a.totalAmount)
    .i64(a.reviewWindowSecs)
    .i64(a.gracePeriodSecs)
    .i64(a.revisionExtensionSecs)
    .u32(a.milestones.length);
  for (const m of a.milestones) w.u64(m.amount).i64(m.deadline).u8(m.criteriaCount);
  return w.done();
}

export const encodeAccept = (hashHex: string, version: number) =>
  new Writer().bytes(DISCRIMINATORS.accept_agreement).fixed(hexToBytes(hashHex), 32).u16(version).done();

export const encodeCancel = () => new Writer().bytes(DISCRIMINATORS.cancel_before_accept).done();

export const encodeSubmit = (index: number, submissionHashHex: string) =>
  new Writer().bytes(DISCRIMINATORS.submit_milestone).u8(index).fixed(hexToBytes(submissionHashHex), 32).done();

export const encodeReject = (index: number, criterionIndex: number, reasonHashHex: string) =>
  new Writer()
    .bytes(DISCRIMINATORS.reject_milestone)
    .u8(index)
    .u8(criterionIndex)
    .fixed(hexToBytes(reasonHashHex), 32)
    .done();

export const encodeIndexOnly = (name: "approve_milestone" | "claim_after_timeout" | "reclaim_expired", index: number) =>
  new Writer().bytes(DISCRIMINATORS[name]).u8(index).done();

// ---- Instruction builders (account order = Rust Accounts struct order) ---------------------

const ro = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
const rw = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
const signer = (pubkey: PublicKey, writable = false) => ({ pubkey, isSigner: true, isWritable: writable });

export interface EscrowRefs {
  programId: PublicKey;
  client: PublicKey;
  freelancer: PublicKey;
  mint: PublicKey;
  agreementId: string;
}

export function escrowAddresses(r: EscrowRefs) {
  const escrow = findEscrowPda(r.programId, r.client, r.agreementId);
  return { escrow, vault: findAta(escrow, r.mint) };
}

export function createAndFundIx(r: EscrowRefs, args: CreateArgs) {
  const { escrow, vault } = escrowAddresses(r);
  return new TransactionInstruction({
    programId: r.programId,
    keys: [
      signer(r.client, true),
      ro(r.mint),
      rw(escrow),
      rw(vault),
      rw(findAta(r.client, r.mint)),
      ro(TOKEN_PROGRAM_ID),
      ro(ASSOCIATED_TOKEN_PROGRAM_ID),
      ro(SystemProgram.programId),
    ],
    data: Buffer.from(encodeCreateAndFund(args)),
  });
}

function freelancerIx(r: EscrowRefs, data: Uint8Array) {
  const { escrow } = escrowAddresses(r);
  return new TransactionInstruction({
    programId: r.programId,
    keys: [signer(r.freelancer), rw(escrow)],
    data: Buffer.from(data),
  });
}

export const acceptIx = (r: EscrowRefs, hashHex: string, version: number) => freelancerIx(r, encodeAccept(hashHex, version));
export const submitIx = (r: EscrowRefs, index: number, hashHex: string) => freelancerIx(r, encodeSubmit(index, hashHex));

export function rejectIx(r: EscrowRefs, index: number, criterionIndex: number, reasonHashHex: string) {
  const { escrow } = escrowAddresses(r);
  return new TransactionInstruction({
    programId: r.programId,
    keys: [signer(r.client), rw(escrow)],
    data: Buffer.from(encodeReject(index, criterionIndex, reasonHashHex)),
  });
}

function refundIx(r: EscrowRefs, data: Uint8Array) {
  const { escrow, vault } = escrowAddresses(r);
  return new TransactionInstruction({
    programId: r.programId,
    keys: [signer(r.client), rw(escrow), ro(r.mint), rw(vault), rw(findAta(r.client, r.mint)), ro(TOKEN_PROGRAM_ID)],
    data: Buffer.from(data),
  });
}

export const cancelIx = (r: EscrowRefs) => refundIx(r, encodeCancel());
export const reclaimIx = (r: EscrowRefs, index: number) => refundIx(r, encodeIndexOnly("reclaim_expired", index));

function payIx(r: EscrowRefs, signerKey: PublicKey, data: Uint8Array) {
  const { escrow, vault } = escrowAddresses(r);
  return new TransactionInstruction({
    programId: r.programId,
    keys: [signer(signerKey), rw(escrow), ro(r.mint), rw(vault), rw(findAta(r.freelancer, r.mint)), ro(TOKEN_PROGRAM_ID)],
    data: Buffer.from(data),
  });
}

export const approveIx = (r: EscrowRefs, index: number) => payIx(r, r.client, encodeIndexOnly("approve_milestone", index));
export const claimIx = (r: EscrowRefs, index: number) => payIx(r, r.freelancer, encodeIndexOnly("claim_after_timeout", index));

// ---- Escrow account decoding --------------------------------------------------------------

export interface OnChainMilestone {
  amount: string;
  deadline: number;
  status: MilestoneStatus;
  criteriaCount: number;
  submittedAt: number;
  submissionHash: string;
  rejectionCount: number;
  rejectedCriterion: number;
  rejectionReasonHash: string;
}

export interface OnChainEscrow {
  client: string;
  freelancer: string;
  mint: string;
  agreementId: string; // hex (16 bytes)
  bump: number;
  status: EscrowStatus;
  agreementHash: string;
  version: number;
  totalAmount: string;
  reviewWindowSecs: number;
  gracePeriodSecs: number;
  revisionExtensionSecs: number;
  createdAt: number;
  acceptedAt: number;
  milestoneCount: number;
  milestones: OnChainMilestone[];
}

export function decodeEscrow(data: Uint8Array): OnChainEscrow {
  if (data.length < ESCROW_ACCOUNT_SIZE) throw new Error("escrow account too small");
  for (let i = 0; i < 8; i++) {
    if (data[i] !== ESCROW_ACCOUNT_DISCRIMINATOR[i]) throw new Error("not an Escrow account");
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let o = 8;
  const take = (n: number) => {
    const s = data.slice(o, o + n);
    o += n;
    return s;
  };
  const u8 = () => data[o++];
  const u16 = () => {
    const v = view.getUint16(o, true);
    o += 2;
    return v;
  };
  const u64 = () => {
    const v = view.getBigUint64(o, true);
    o += 8;
    return v.toString();
  };
  const i64 = () => {
    const v = view.getBigInt64(o, true);
    o += 8;
    return Number(v);
  };
  const pk = () => new PublicKey(take(32)).toBase58();
  const enumOf = <T extends readonly string[]>(values: T): T[number] => {
    const v = u8();
    if (v >= values.length) throw new Error("invalid enum value");
    return values[v];
  };

  const escrow: OnChainEscrow = {
    client: pk(),
    freelancer: pk(),
    mint: pk(),
    agreementId: bytesToHex(take(16)),
    bump: u8(),
    status: enumOf(ESCROW_STATUSES),
    agreementHash: bytesToHex(take(32)),
    version: u16(),
    totalAmount: u64(),
    reviewWindowSecs: i64(),
    gracePeriodSecs: i64(),
    revisionExtensionSecs: i64(),
    createdAt: i64(),
    acceptedAt: i64(),
    milestoneCount: u8(),
    milestones: [],
  };
  const all: OnChainMilestone[] = [];
  for (let i = 0; i < 5; i++) {
    all.push({
      amount: u64(),
      deadline: i64(),
      status: enumOf(MILESTONE_STATUSES),
      criteriaCount: u8(),
      submittedAt: i64(),
      submissionHash: bytesToHex(take(32)),
      rejectionCount: u8(),
      rejectedCriterion: u8(),
      rejectionReasonHash: bytesToHex(take(32)),
    });
  }
  if (escrow.milestoneCount < 1 || escrow.milestoneCount > 5) throw new Error("invalid milestone count");
  escrow.milestones = all.slice(0, escrow.milestoneCount);
  return escrow;
}
