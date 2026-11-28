// Offline IDL compatibility check: the hand-written client (apps/web/src/lib/program.ts) and the
// readable error table (apps/web/src/lib/programErrors.ts) must match the IDL exported from the
// deployed program (apps/web/src/idl/bountymind.json, Anchor 0.29 legacy format).
// No network, no Anchor dependency: the IDL is read as plain JSON and decoded by a tiny
// IDL-driven Borsh reader below.
// Run: node --test tests/program/   (from the repository root)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(new URL("../../apps/web/package.json", import.meta.url));
const { PublicKey, SystemProgram } = require("@solana/web3.js");
const program = await import("../../apps/web/src/lib/program.ts");
const errors = await import("../../apps/web/src/lib/programErrors.ts");

const idl = JSON.parse(readFileSync(new URL("../../apps/web/src/idl/bountymind.json", import.meta.url), "utf8"));
const vectors = JSON.parse(readFileSync(new URL("../../packages/shared/program-vectors.json", import.meta.url), "utf8"));

const sha8 = (s: string) => [...createHash("sha256").update(s).digest().subarray(0, 8)];
const snake = (s: string) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const key = (label: string) => new PublicKey(createHash("sha256").update(label).digest());

// ---- Minimal IDL-driven Borsh reader (legacy 0.29 type syntax) ---------------------------
type IdlType = string | { array: [IdlType, number] } | { vec: IdlType } | { defined: string };
const typeDefs = new Map<string, any>([...idl.types, ...idl.accounts].map((t: any) => [t.name, t.type]));

class Reader {
  o = 0;
  b: Uint8Array;
  constructor(b: Uint8Array) {
    this.b = b;
  }
  take(n: number) {
    if (this.o + n > this.b.length) throw new Error("read past end");
    const s = this.b.subarray(this.o, this.o + n);
    this.o += n;
    return s;
  }
}

/** Canonical JS value: u64 -> decimal string, i64 -> number, [u8; N] -> hex, pubkey -> base58, enum -> name. */
function read(t: IdlType, r: Reader): unknown {
  if (typeof t === "string") {
    const v = new DataView(r.b.buffer, r.b.byteOffset + r.o);
    switch (t) {
      case "u8": return r.take(1)[0];
      case "bool": return r.take(1)[0] === 1;
      case "u16": { const x = v.getUint16(0, true); r.take(2); return x; }
      case "u32": { const x = v.getUint32(0, true); r.take(4); return x; }
      case "u64": { const x = v.getBigUint64(0, true); r.take(8); return x.toString(); }
      case "i64": { const x = v.getBigInt64(0, true); r.take(8); return Number(x); }
      case "publicKey": return new PublicKey(r.take(32)).toBase58();
      default: throw new Error(`unsupported IDL type ${t}`);
    }
  }
  if ("array" in t) {
    const [inner, n] = t.array;
    if (inner === "u8") return hex(r.take(n));
    return Array.from({ length: n }, () => read(inner, r));
  }
  if ("vec" in t) {
    const n = read("u32", r) as number;
    return Array.from({ length: n }, () => read(t.vec, r));
  }
  const def = typeDefs.get(t.defined);
  if (!def) throw new Error(`unknown defined type ${t.defined}`);
  if (def.kind === "enum") {
    const i = r.take(1)[0];
    if (i >= def.variants.length) throw new Error("bad enum value");
    return def.variants[i].name;
  }
  return Object.fromEntries(def.fields.map((f: any) => [f.name, read(f.type, r)]));
}

function size(t: IdlType): number {
  const fixed: Record<string, number> = { u8: 1, bool: 1, u16: 2, u32: 4, u64: 8, i64: 8, publicKey: 32 };
  if (typeof t === "string") return fixed[t];
  if ("array" in t) return size(t.array[0]) * t.array[1];
  if ("vec" in t) throw new Error("vec has no fixed size");
  const def = typeDefs.get(t.defined);
  return def.kind === "enum" ? 1 : def.fields.reduce((n: number, f: any) => n + size(f.type), 0);
}

/** Decode instruction data with the IDL: discriminator + args, every byte consumed. */
function decodeIx(name: string, data: Uint8Array) {
  const ix = idl.instructions.find((i: any) => i.name === name);
  assert.deepEqual([...data.subarray(0, 8)], sha8(`global:${snake(name)}`), `${name} discriminator`);
  const r = new Reader(data);
  r.take(8);
  const args = Object.fromEntries(ix.args.map((a: any) => [a.name, read(a.type, r)]));
  assert.equal(r.o, data.length, `${name}: trailing bytes after IDL args`);
  return args;
}

// ---- Tests ---------------------------------------------------------------------------------
test("IDL is the legacy Anchor 0.29 format this client is written against", () => {
  assert.equal(idl.name, "bountymind");
  assert.equal(idl.address, undefined, "0.30+ IDL detected: re-check the integration");
  for (const ix of idl.instructions) {
    for (const a of ix.accounts) assert.ok("isMut" in a && "isSigner" in a, `${ix.name}.${a.name} legacy account flags`);
  }
});

test("instruction set, order and discriminators match program.ts", () => {
  const names = idl.instructions.map((i: any) => snake(i.name));
  assert.deepEqual(names, Object.keys(program.DISCRIMINATORS));
  for (const n of names) assert.deepEqual([...program.DISCRIMINATORS[n]], sha8(`global:${n}`), n);
});

test("Escrow account: discriminator, size and enum order match program.ts", () => {
  assert.deepEqual(idl.accounts.map((a: any) => a.name), ["Escrow"]);
  assert.deepEqual(program.ESCROW_ACCOUNT_DISCRIMINATOR, sha8("account:Escrow"));
  assert.equal(8 + size({ defined: "Escrow" }), program.ESCROW_ACCOUNT_SIZE);
  assert.equal(size({ defined: "Milestone" }), program.MILESTONE_SIZE);
  const variants = (n: string) => typeDefs.get(n).variants.map((v: any) => v.name);
  assert.deepEqual(variants("EscrowStatus"), [...program.ESCROW_STATUSES]);
  assert.deepEqual(variants("MilestoneStatus"), [...program.MILESTONE_STATUSES]);
});

// Shared fixture for builder checks.
const programId = key("bountymind-test-program");
const r = {
  programId,
  client: key("client"),
  freelancer: key("freelancer"),
  mint: key("mint"),
  agreementId: "0f8b6f0e-5a7c-4c1e-9d0b-2b6a1f3e4c5d",
};
const { escrow, vault } = program.escrowAddresses(r);
const hashA = "11".repeat(32);
const hashB = "22".repeat(32);

const builders: Record<string, { ix: any; signer: any; args: Record<string, unknown> }> = {
  createAndFund: {
    ix: program.createAndFundIx(r, {
      agreementId: r.agreementId,
      agreementHash: hashA,
      version: 3,
      freelancer: r.freelancer,
      totalAmount: "18446744073709551615",
      reviewWindowSecs: 120,
      gracePeriodSecs: 345600,
      revisionExtensionSecs: 259200,
      milestones: [
        { amount: "18446744073709551614", deadline: 1800000000, criteriaCount: 1 },
        { amount: "1", deadline: 1900000000, criteriaCount: 10 },
      ],
    }),
    signer: r.client,
    args: {
      args: {
        agreementId: "0f8b6f0e5a7c4c1e9d0b2b6a1f3e4c5d",
        agreementHash: hashA,
        version: 3,
        freelancer: r.freelancer.toBase58(),
        totalAmount: "18446744073709551615",
        reviewWindowSecs: 120,
        gracePeriodSecs: 345600,
        revisionExtensionSecs: 259200,
        milestones: [
          { amount: "18446744073709551614", deadline: 1800000000, criteriaCount: 1 },
          { amount: "1", deadline: 1900000000, criteriaCount: 10 },
        ],
      },
    },
  },
  acceptAgreement: { ix: program.acceptIx(r, hashA, 65535), signer: r.freelancer, args: { expectedHash: hashA, expectedVersion: 65535 } },
  cancelBeforeAccept: { ix: program.cancelIx(r), signer: r.client, args: {} },
  submitMilestone: { ix: program.submitIx(r, 4, hashB), signer: r.freelancer, args: { index: 4, submissionHash: hashB } },
  approveMilestone: { ix: program.approveIx(r, 2), signer: r.client, args: { index: 2 } },
  rejectMilestone: {
    ix: program.rejectIx(r, 1, 9, hashB),
    signer: r.client,
    args: { index: 1, criterionIndex: 9, reasonHash: hashB },
  },
  claimAfterTimeout: { ix: program.claimIx(r, 0), signer: r.freelancer, args: { index: 0 } },
  reclaimExpired: { ix: program.reclaimIx(r, 255), signer: r.client, args: { index: 255 } },
};

test("every IDL instruction has a builder", () => {
  assert.deepEqual(Object.keys(builders).sort(), idl.instructions.map((i: any) => i.name).sort());
});

test("builders: account order, signer/writable flags and addresses match the IDL", () => {
  for (const ixDef of idl.instructions) {
    const { ix, signer } = builders[ixDef.name];
    assert.ok(ix.programId.equals(programId), `${ixDef.name} program id`);
    assert.equal(ix.keys.length, ixDef.accounts.length, `${ixDef.name} account count`);
    const expectedAddress: Record<string, any> = {
      client: r.client,
      freelancer: r.freelancer,
      signer,
      mint: r.mint,
      escrow,
      vault,
      clientToken: program.findAta(r.client, r.mint),
      freelancerToken: program.findAta(r.freelancer, r.mint),
      tokenProgram: program.TOKEN_PROGRAM_ID,
      associatedTokenProgram: program.ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    };
    ixDef.accounts.forEach((a: any, i: number) => {
      const k = ix.keys[i];
      const where = `${ixDef.name}.${a.name} (#${i})`;
      assert.equal(k.isSigner, a.isSigner, `${where} isSigner`);
      assert.equal(k.isWritable, a.isMut, `${where} isMut`);
      assert.ok(expectedAddress[a.name], `${where}: no expected address for this IDL account name`);
      assert.equal(k.pubkey.toBase58(), expectedAddress[a.name].toBase58(), `${where} address`);
    });
  }
});

test("builders: instruction data decodes with the IDL argument types, byte for byte", () => {
  for (const ixDef of idl.instructions) {
    const { ix, args } = builders[ixDef.name];
    assert.deepEqual(decodeIx(ixDef.name, new Uint8Array(ix.data)), args, ixDef.name);
  }
});

test("Escrow account: IDL decoding of the shared vector equals program.decodeEscrow", () => {
  const data = new Uint8Array(Buffer.from(vectors.escrow_account.data_hex, "hex"));
  assert.equal(data.length, program.ESCROW_ACCOUNT_SIZE);
  const r2 = new Reader(data);
  r2.take(8);
  const viaIdl: any = read({ defined: "Escrow" }, r2);
  assert.equal(r2.o, data.length, "IDL Escrow layout consumes the whole account");
  const viaClient: any = program.decodeEscrow(data);
  const { milestones: idlMilestones, ...idlHead } = viaIdl;
  const { milestones: clientMilestones, ...clientHead } = viaClient;
  assert.deepEqual(clientHead, idlHead);
  assert.ok(clientMilestones.length >= 1 && clientMilestones.length <= 5);
  clientMilestones.forEach((m: any, i: number) => assert.deepEqual(m, idlMilestones[i], `milestone ${i}`));
});

test("readable error table equals the IDL errors (codes, names, messages)", () => {
  assert.deepEqual(errors.PROGRAM_ERRORS.map((e: any) => ({ ...e })), idl.errors);
  assert.equal(errors.lookupProgramError(6020).name, "ReviewWindowOpen");
  assert.equal(errors.lookupProgramError(5999), null);
  assert.equal(errors.lookupProgramError(6025), null);
});

test("error translation: only BountyMind instructions are attributed", () => {
  const pid = programId.toBase58();
  const ata = program.ASSOCIATED_TOKEN_PROGRAM_ID.toBase58();
  const ixIds = [ata, pid]; // e.g. createAtaIdempotent + approve_milestone

  // Confirmed-transaction error shape.
  assert.equal(errors.programErrorCodeFromTxError({ InstructionError: [1, { Custom: 6020 }] }, pid, ixIds), 6020);
  assert.equal(errors.programErrorCodeFromTxError({ InstructionError: [0, { Custom: 6020 }] }, pid, ixIds), null);
  assert.equal(errors.programErrorCodeFromTxError({ InstructionError: [1, "InvalidAccountData"] }, pid, ixIds), null);
  assert.equal(errors.programErrorCodeFromTxError("AccountInUse", pid, ixIds), null);

  // Preflight message (index form), nested the way wallet adapters wrap errors.
  const preflight = { message: "wallet error", error: { message: "Transaction simulation failed: Error processing Instruction 1: custom program error: 0x177c" } };
  assert.equal(errors.programErrorCodeFromError(preflight, pid, ixIds), 0x177c);
  const otherIx = { message: "Transaction simulation failed: Error processing Instruction 0: custom program error: 0x1" };
  assert.equal(errors.programErrorCodeFromError(otherIx, pid, ixIds), null);

  // Simulation logs naming the failing program.
  const logs = { logs: [`Program ${ata} success`, `Program ${pid} failed: custom program error: 0x1774`] };
  assert.equal(errors.programErrorCodeFromError(logs, pid, ixIds), 0x1774);
  const foreignLog = { logs: [`Program ${ata} failed: custom program error: 0x1774`] };
  assert.equal(errors.programErrorCodeFromError(foreignLog, pid, ixIds), null);

  assert.equal(errors.describeProgramErrorCode(6020), "Review window is still open (ReviewWindowOpen, 6020)");
  assert.equal(errors.describeProgramErrorCode(6999), null);
  assert.equal(errors.describeProgramErrorCode(null), null);
});
