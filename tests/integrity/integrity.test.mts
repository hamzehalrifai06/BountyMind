// R2-a / R1 frontend regressions: agreement ↔ on-chain escrow integrity, party check, gating,
// and funded-but-unrecorded detection. Pure logic (apps/web/src/lib/integrity.ts); no RPC.
// Run: node --test tests/integrity/   (from the repository root)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(new URL("../../apps/web/package.json", import.meta.url));
const { PublicKey } = require("@solana/web3.js");
const program = await import("../../apps/web/src/lib/program.ts");
const { hashDocument } = await import("../../apps/web/src/lib/canonical.ts");
const I = await import("../../apps/web/src/lib/integrity.ts");

const vectors = JSON.parse(readFileSync(new URL("../../packages/shared/program-vectors.json", import.meta.url), "utf8"));

// ---- minimal escrow encoder (mirror of program.decodeEscrow), checked against the Python vector ----

type Ms = { amount: string; deadline: number; status: string; criteriaCount: number; submittedAt: number; submissionHash: string; rejectionCount: number; rejectedCriterion: number; rejectionReasonHash: string };
type Escrow = {
  client: string; freelancer: string; mint: string; agreementId: string; bump: number; status: string;
  agreementHash: string; version: number; totalAmount: string; reviewWindowSecs: number; gracePeriodSecs: number;
  revisionExtensionSecs: number; createdAt: number; acceptedAt: number; milestoneCount: number; milestones: Ms[];
};

function encodeEscrow(e: Escrow): Uint8Array {
  const out = new Uint8Array(program.ESCROW_ACCOUNT_SIZE);
  const view = new DataView(out.buffer);
  let o = 0;
  const put = (b: Uint8Array | number[]) => { out.set(b, o); o += b.length; };
  const u8 = (v: number) => { out[o++] = v; };
  const u16 = (v: number) => { view.setUint16(o, v, true); o += 2; };
  const u64 = (v: string) => { view.setBigUint64(o, BigInt(v), true); o += 8; };
  const i64 = (v: number) => { view.setBigInt64(o, BigInt(v), true); o += 8; };
  const pk = (k: string) => put(new PublicKey(k).toBytes());
  put(program.ESCROW_ACCOUNT_DISCRIMINATOR);
  pk(e.client); pk(e.freelancer); pk(e.mint);
  put(program.hexToBytes(e.agreementId)); u8(e.bump);
  u8(program.ESCROW_STATUSES.indexOf(e.status as never));
  put(program.hexToBytes(e.agreementHash)); u16(e.version); u64(e.totalAmount);
  i64(e.reviewWindowSecs); i64(e.gracePeriodSecs); i64(e.revisionExtensionSecs); i64(e.createdAt); i64(e.acceptedAt);
  u8(e.milestoneCount);
  for (let i = 0; i < 5; i++) {
    const m = e.milestones[i] ?? { amount: "0", deadline: 0, status: "Pending", criteriaCount: 0, submittedAt: 0, submissionHash: "00".repeat(32), rejectionCount: 0, rejectedCriterion: 0, rejectionReasonHash: "00".repeat(32) };
    u64(m.amount); i64(m.deadline); u8(program.MILESTONE_STATUSES.indexOf(m.status as never)); u8(m.criteriaCount);
    i64(m.submittedAt); put(program.hexToBytes(m.submissionHash)); u8(m.rejectionCount); u8(m.rejectedCriterion);
    put(program.hexToBytes(m.rejectionReasonHash));
  }
  return out;
}

test("test encoder reproduces the shared Python escrow vector byte for byte", () => {
  const bytes = program.hexToBytes(vectors.escrow_account.data_hex);
  const decoded = program.decodeEscrow(bytes);
  assert.equal(program.bytesToHex(encodeEscrow(decoded as Escrow)), program.bytesToHex(bytes.slice(0, program.ESCROW_ACCOUNT_SIZE)));
});

// ---- fixtures -----------------------------------------------------------------------------

const key = (n: number) => new PublicKey(new Uint8Array(32).fill(n)).toBase58();
const PROGRAM = key(7), CLIENT = key(1), FREELANCER = key(2), MINT = key(3), OTHER = key(9);

const DOC = {
  schema_version: "1", agreement_id: "6f1c2a0e-3b7d-4c8e-9a1f-2d3e4f5a6b7c", version: 2, network: "devnet",
  title: "Landing page", summary: "Coffee roastery landing page", client_wallet: CLIENT, freelancer_wallet: FREELANCER,
  mint: MINT, decimals: 6, total_amount: "3000000", timing_mode: "demo",
  review_window_secs: 120, grace_period_secs: 120, revision_extension_secs: 120,
  scope: ["Landing page"], exclusions: [],
  milestones: [
    { index: 0, title: "Design", description: "d", amount: "1000000", deadline: 1_800_000_600, deliverables: ["Figma"], acceptance_criteria: [{ id: "m1-c1", text: "a" }, { id: "m1-c2", text: "b" }] },
    { index: 1, title: "Build", description: "b", amount: "2000000", deadline: 1_800_001_200, deliverables: ["Site"], acceptance_criteria: [{ id: "m2-c1", text: "c" }] },
  ],
} as const;

const { hash: HASH } = await hashDocument(structuredClone(DOC) as never);

function escrowFor(doc: typeof DOC, over: Partial<Escrow> = {}, msOver: Partial<Ms>[] = []): Escrow {
  return {
    client: doc.client_wallet, freelancer: doc.freelancer_wallet, mint: doc.mint,
    agreementId: doc.agreement_id.replace(/-/g, ""), bump: 254, status: "Active", agreementHash: HASH,
    version: doc.version, totalAmount: doc.total_amount, reviewWindowSecs: 120, gracePeriodSecs: 120,
    revisionExtensionSecs: 120, createdAt: 1_800_000_000, acceptedAt: 1_800_000_050,
    milestoneCount: doc.milestones.length,
    milestones: doc.milestones.map((m, i) => ({
      amount: m.amount, deadline: m.deadline, status: "Pending", criteriaCount: m.acceptance_criteria.length,
      submittedAt: 0, submissionHash: "00".repeat(32), rejectionCount: 0, rejectedCriterion: 0,
      rejectionReasonHash: "00".repeat(32), ...(msOver[i] ?? {}),
    })),
    ...over,
  };
}

const fetchOf = (e: Escrow, owner = PROGRAM) => async () => ({ owner, data: encodeEscrow(e) });

async function compare(e: Escrow | null, opts: { localHash?: string | null; owner?: string; down?: boolean } = {}) {
  const read = await I.readEscrowAccount(
    opts.down ? async () => { throw new Error("fetch failed: ECONNREFUSED"); } : e ? fetchOf(e, opts.owner) : async () => null,
    PROGRAM,
    program.decodeEscrow,
  );
  return I.compareAgreementWithEscrow({
    doc: DOC as never, storedHash: HASH, localHash: "localHash" in opts ? opts.localHash : HASH, read, expectedMint: MINT,
  });
}

// ---- integrity: verified / mismatch / unavailable -----------------------------------------------

test("matching hash, version and structured fields → verified", async () => {
  const r = await compare(escrowFor(DOC));
  assert.equal(r.status, "verified", r.reason);
  assert.ok(r.checks.length >= 12 && r.checks.every((c) => c.ok));
});

test("hash mismatch → mismatch", async () => {
  const r = await compare(escrowFor(DOC, { agreementHash: "ab".repeat(32) }));
  assert.equal(r.status, "mismatch");
  assert.ok(r.checks.some((c) => !c.ok && c.label.startsWith("Agreement hash")));
});

test("version mismatch → mismatch", async () => {
  const r = await compare(escrowFor(DOC, { version: 1 }));
  assert.equal(r.status, "mismatch");
  assert.ok(r.checks.some((c) => !c.ok && c.label.startsWith("Agreement version")));
});

for (const [name, over] of [
  ["client", { client: OTHER }], ["freelancer", { freelancer: OTHER }], ["mint", { mint: OTHER }],
  ["agreement id", { agreementId: "11".repeat(16) }], ["total", { totalAmount: "3000001" }],
  ["review window", { reviewWindowSecs: 121 }], ["grace period", { gracePeriodSecs: 1 }],
  ["revision window", { revisionExtensionSecs: 0 }], ["milestone count", { milestoneCount: 1, milestones: escrowFor(DOC).milestones.slice(0, 1) }],
] as [string, Partial<Escrow>][]) {
  test(`structured field differs (${name}) → mismatch`, async () => {
    assert.equal((await compare(escrowFor(DOC, over))).status, "mismatch");
  });
}

test("milestone amount or criteria count differs → mismatch", async () => {
  assert.equal((await compare(escrowFor(DOC, {}, [{ amount: "999999" }]))).status, "mismatch");
  assert.equal((await compare(escrowFor(DOC, {}, [{}, { criteriaCount: 2 }]))).status, "mismatch");
});

test("deadline extension rule: extended after a rejection is consistent, otherwise not", async () => {
  const later = DOC.milestones[0].deadline + 500;
  assert.equal((await compare(escrowFor(DOC, {}, [{ deadline: later, rejectionCount: 1 }]))).status, "verified");
  assert.equal((await compare(escrowFor(DOC, {}, [{ deadline: later, rejectionCount: 2, status: "Disputed" }]))).status, "verified");
  assert.equal((await compare(escrowFor(DOC, {}, [{ deadline: later, rejectionCount: 0 }]))).status, "mismatch");
  assert.equal((await compare(escrowFor(DOC, {}, [{ deadline: DOC.milestones[0].deadline - 1, rejectionCount: 1 }]))).status, "mismatch");
  assert.equal(I.deadlineConsistent(100, 100, 0), true);
});

test("RPC unavailable → unavailable, never verified", async () => {
  const r = await compare(escrowFor(DOC), { down: true });
  assert.equal(r.status, "unavailable");
  assert.match(r.reason ?? "", /could not be reached/);
  assert.ok(r.checks.every((c) => c.label.includes("fingerprint") || !c.ok) && !r.checks.some((c) => c.label.startsWith("Agreement hash")));
});

test("fingerprint still computing → unavailable; definite local fingerprint failure → mismatch even offline", async () => {
  assert.equal((await compare(escrowFor(DOC), { localHash: undefined })).status, "unavailable");
  assert.equal((await compare(escrowFor(DOC), { localHash: null })).status, "mismatch");
  assert.equal((await compare(escrowFor(DOC), { localHash: null, down: true })).status, "mismatch");
});

test("funded on record but escrow missing / foreign / undecodable → mismatch", async () => {
  assert.equal((await compare(null)).status, "mismatch");
  assert.equal((await compare(escrowFor(DOC), { owner: OTHER })).status, "mismatch");
  const garbage = await I.readEscrowAccount(async () => ({ owner: PROGRAM, data: new Uint8Array(40) }), PROGRAM, program.decodeEscrow);
  assert.equal(garbage.kind, "invalid");
});

// ---- party validation -------------------------------------------------------------------------

test("signing wallet must be the party the user acts as", () => {
  assert.deepEqual(I.checkSigningWallet(DOC as never, "client", CLIENT, CLIENT), { ok: true });
  assert.deepEqual(I.checkSigningWallet(DOC as never, "freelancer", FREELANCER, FREELANCER), { ok: true });
  assert.equal(I.checkSigningWallet(DOC as never, "client", CLIENT, FREELANCER).ok, false);
  assert.equal(I.checkSigningWallet(DOC as never, "client", CLIENT, null).ok, false);
  assert.equal(I.checkSigningWallet(DOC as never, "client", OTHER, OTHER).ok, false);
  assert.equal(I.checkSigningWallet(DOC as never, null, OTHER, OTHER).ok, false);
});

// ---- gating: actions blocked on a real mismatch; Local Demo unchanged ----------------------------

const gate = (over: Partial<Parameters<typeof I.escrowGate>[0]>) =>
  I.escrowGate({ simulated: false, fundedOnRecord: true, integrityStatus: "verified", read: null, partyOk: true, ...over });

test("escrow actions: allowed only when verified and signed by the right party", () => {
  assert.equal(gate({}).chainActionsAllowed, true);
  assert.equal(gate({ integrityStatus: "mismatch" }).chainActionsAllowed, false);
  assert.equal(gate({ integrityStatus: "unavailable" }).chainActionsAllowed, false);
  assert.equal(gate({ integrityStatus: null }).chainActionsAllowed, false); // still checking
  assert.equal(gate({ partyOk: false }).chainActionsAllowed, false);
});

test("Local Demo / simulated agreements are never gated by chain checks", () => {
  const g = gate({ simulated: true, integrityStatus: "mismatch", partyOk: false, read: { kind: "unavailable", reason: "x" } });
  assert.deepEqual(g, { integrityGate: "not_applicable", unrecordedOnchain: false, chainActionsAllowed: true });
});

test("unfunded Devnet agreement with no escrow: funding allowed, nothing to recover", () => {
  const g = gate({ fundedOnRecord: false, integrityStatus: null, read: { kind: "missing" } });
  assert.equal(g.unrecordedOnchain, false);
  assert.equal(g.chainActionsAllowed, true);
});

// ---- recovery flow -----------------------------------------------------------------------------

test("escrow on-chain but not recorded → recovery offered, funding/edits frozen", async () => {
  const read = await I.readEscrowAccount(fetchOf(escrowFor(DOC, { status: "AwaitingAcceptance" })), PROGRAM, program.decodeEscrow);
  assert.equal(read.kind, "found");
  const g = gate({ fundedOnRecord: false, integrityStatus: null, read });
  assert.equal(g.unrecordedOnchain, true);
  assert.equal(g.chainActionsAllowed, false);
});

test("lamports sent to the escrow address (system-owned) is not funding", async () => {
  const read = await I.readEscrowAccount(async () => ({ owner: key(0), data: new Uint8Array(0) }), PROGRAM, program.decodeEscrow);
  assert.equal(read.kind, "invalid");
  assert.equal(gate({ fundedOnRecord: false, integrityStatus: null, read }).unrecordedOnchain, false);
});

test("RPC down while probing an unfunded agreement → no false recovery prompt", async () => {
  const read = await I.readEscrowAccount(async () => { throw new Error("timeout"); }, PROGRAM, program.decodeEscrow);
  assert.equal(read.kind, "unavailable");
  assert.equal(gate({ fundedOnRecord: false, integrityStatus: null, read }).unrecordedOnchain, false);
});

test("recovery / mismatch error codes from the backend have plain-language explanations", () => {
  for (const code of ["escrow_exists", "funded_version_unapproved", "agreement_hash_mismatch", "agreement_version_mismatch", "chain_unavailable", "not_funded"]) {
    assert.ok(I.describeIntegrityError(code), code);
  }
  assert.equal(I.describeIntegrityError("something_else"), null);
  assert.equal(I.describeIntegrityError(undefined), null);
});

// ---- recorded state behind the chain (milestone approval regression) ----------------------------
// Incident: submit_milestone confirmed on-chain but POST /tx failed, so the recorded milestone stayed
// "Pending" and the client was never offered "Approve". The UI must detect this and offer a re-sync.

const Z = "00".repeat(32);
const SUB = "31".repeat(32);
const chainMs = (status: string, submittedAt = 0, submissionHash = Z, rejectionCount = 0) => ({
  amount: "15000000", deadline: 1_796_125_620, status, criteriaCount: 1, submittedAt, submissionHash,
  rejectionCount, rejectedCriterion: 0, rejectionReasonHash: Z,
});
const mirrorMs = (index: number, status: string, submitted_at = 0, submission_hash = Z, rejection_count = 0) => ({
  index, amount: "15000000", deadline: 1_796_125_620, status, criteria_count: 1, submitted_at, submission_hash,
  rejection_count, rejected_criterion: 0, rejection_reason_hash: Z,
});
const found = (status: string, milestones: ReturnType<typeof chainMs>[]) =>
  ({ kind: "found", escrow: { status, milestones } }) as never;
const mirror = (status: string, milestones: ReturnType<typeof mirrorMs>[]) => ({ status, milestones }) as never;

test("unrecorded on-chain submission → recorded state is behind the chain (offer Re-read chain)", () => {
  const rec = mirror("Active", [mirrorMs(0, "Pending"), mirrorMs(1, "Pending")]);
  const read = found("Active", [chainMs("Submitted", 1_795_886_546, SUB), chainMs("Pending")]);
  assert.equal(I.mirrorBehindChain(rec, read), true);
});

test("recorded state equal to the chain → no stale-state prompt", () => {
  const rec = mirror("Active", [mirrorMs(0, "Submitted", 1_795_886_546, SUB), mirrorMs(1, "Pending")]);
  const read = found("Active", [chainMs("Submitted", 1_795_886_546, SUB), chainMs("Pending")]);
  assert.equal(I.mirrorBehindChain(rec, read), false);
});

test("unrecorded approval / rejection / escrow status changes are detected", () => {
  const rec = mirror("Active", [mirrorMs(0, "Submitted", 5, SUB)]);
  assert.equal(I.mirrorBehindChain(rec, found("Active", [chainMs("Paid", 5, SUB)])), true);
  assert.equal(I.mirrorBehindChain(rec, found("Active", [chainMs("Pending", 5, SUB, 1)])), true);
  assert.equal(I.mirrorBehindChain(rec, found("Completed", [chainMs("Submitted", 5, SUB)])), true);
});

test("no chain read, a missing/invalid/unavailable read, or no escrow on record → never claims staleness", () => {
  const rec = mirror("Active", [mirrorMs(0, "Pending")]);
  assert.equal(I.mirrorBehindChain(rec, null), false);
  for (const read of [{ kind: "missing" }, { kind: "invalid", reason: "x" }, { kind: "unavailable", reason: "rpc" }]) {
    assert.equal(I.mirrorBehindChain(rec, read as never), false);
  }
  assert.equal(I.mirrorBehindChain(null, found("Active", [chainMs("Submitted")])), false);
});
