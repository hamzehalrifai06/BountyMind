// Cross-language program layout check: apps/web/src/lib/program.ts must match the Python
// layout (apps/api/app/solana/layout.py) and @solana/web3.js address derivation.
// Run: node --test tests/program/   (from the repository root)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(new URL("../../apps/web/package.json", import.meta.url));
const { PublicKey } = require("@solana/web3.js");
const program = await import("../../apps/web/src/lib/program.ts");

const v = JSON.parse(readFileSync(new URL("../../packages/shared/program-vectors.json", import.meta.url), "utf8"));

test("discriminators are sha256('global:<name>')[0..8] and match Python", () => {
  for (const [name, bytes] of Object.entries(program.DISCRIMINATORS)) {
    const expected = [...createHash("sha256").update(`global:${name}`).digest().subarray(0, 8)];
    assert.deepEqual([...(bytes as number[])], expected, name);
    assert.deepEqual([...(bytes as number[])], v.discriminators[name], name);
  }
  assert.deepEqual(program.ESCROW_ACCOUNT_DISCRIMINATOR, v.escrow_account_discriminator);
});

test("escrow PDA and vault ATA match the pure-Python derivation", () => {
  const p = v.pda;
  const escrow = program.findEscrowPda(new PublicKey(p.program_id), new PublicKey(p.client), p.agreement_id);
  assert.equal(escrow.toBase58(), p.escrow);
  assert.equal(program.findAta(escrow, new PublicKey(p.mint)).toBase58(), p.vault);
});

test("instruction encodings match Python byte for byte", () => {
  for (const ix of v.instructions) {
    const a = ix.args;
    let data: Uint8Array;
    switch (ix.name) {
      case "create_and_fund":
        data = program.encodeCreateAndFund({
          agreementId: v.pda.agreement_id,
          agreementHash: a.agreement_hash,
          version: Number(a.version),
          freelancer: new PublicKey(a.freelancer),
          totalAmount: a.total_amount,
          reviewWindowSecs: Number(a.review_window_secs),
          gracePeriodSecs: Number(a.grace_period_secs),
          revisionExtensionSecs: Number(a.revision_extension_secs),
          milestones: a.milestones.map((m: any) => ({
            amount: m.amount,
            deadline: Number(m.deadline),
            criteriaCount: Number(m.criteria_count),
          })),
        });
        break;
      case "accept_agreement":
        data = program.encodeAccept(a.expected_hash, a.expected_version);
        break;
      case "cancel_before_accept":
        data = program.encodeCancel();
        break;
      case "submit_milestone":
        data = program.encodeSubmit(a.index, a.submission_hash);
        break;
      case "reject_milestone":
        data = program.encodeReject(a.index, a.criterion_index, a.reason_hash);
        break;
      default:
        data = program.encodeIndexOnly(ix.name, a.index);
    }
    assert.equal(program.bytesToHex(data), ix.data_hex, ix.name);
  }
});

test("escrow account decoding matches Python", () => {
  const d = program.decodeEscrow(program.hexToBytes(v.escrow_account.data_hex));
  const e = v.escrow_account.decoded;
  assert.equal(d.client, e.client);
  assert.equal(d.freelancer, e.freelancer);
  assert.equal(d.mint, e.mint);
  assert.equal(d.status, e.status);
  assert.equal(d.agreementHash, e.agreement_hash);
  assert.equal(d.version, e.version);
  assert.equal(d.totalAmount, e.total_amount);
  assert.equal(d.milestoneCount, e.milestones.length);
  e.milestones.forEach((m: any, i: number) => {
    const got = d.milestones[i];
    assert.equal(got.amount, m.amount);
    assert.equal(got.deadline, m.deadline);
    assert.equal(got.status, m.status);
    assert.equal(got.criteriaCount, m.criteria_count);
    assert.equal(got.rejectionCount, m.rejection_count);
    assert.equal(got.rejectedCriterion, m.rejected_criterion);
    assert.equal(got.rejectionReasonHash, m.rejection_reason_hash);
  });
});

test("encoders refuse out-of-range values", () => {
  assert.throws(() => program.encodeIndexOnly("approve_milestone", 256));
  assert.throws(() => program.encodeAccept("00".repeat(31), 1));
  assert.throws(() => program.encodeAccept("00".repeat(32), 70000));
});
