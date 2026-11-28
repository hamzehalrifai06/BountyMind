// On-chain proof UI: real transaction signatures + Explorer links, only after confirmation.
// Pure logic (apps/web/src/lib/txProof.ts) plus source checks of the wiring. No RPC, no wallet.
// Run: node --test tests/ui/   (from the repository root)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const P = await import("../../apps/web/src/lib/txProof.ts");
const SRC = fileURLToPath(new URL("../../apps/web/src/", import.meta.url));
const read = (rel: string) => readFileSync(SRC + rel, "utf8");

// A real, finalized BountyMind Devnet transaction (create_and_fund of the 3-milestone run).
const SIG = "3EDLModdM1v5aAtrHCLET4hWixNuxuo1frUhb3ZWSxRSEoNqoUqNWJ8nc5o585v51tfqGqP1T77xasbEq4EDjGHY";
const DEVNET = P.clusterFromRpcUrl("https://api.devnet.solana.com");

const ALL_ACTIONS = [
  "create_and_fund",
  "accept_agreement",
  "submit_milestone",
  "approve_milestone",
  "reject_milestone",
  "claim_after_timeout",
  "reclaim_expired",
  "cancel_before_accept",
] as const;

// ---- Explorer URL and cluster ------------------------------------------------------------

test("Explorer link uses the exact signature and the devnet cluster", () => {
  assert.equal(P.explorerTxUrlFor(SIG, DEVNET), `https://explorer.solana.com/tx/${SIG}?cluster=devnet`);
  assert.equal(DEVNET.cluster, "devnet");
  assert.equal(DEVNET.label, "Solana Devnet");
});

test("cluster follows the configured RPC; Devnet is the default", () => {
  assert.equal(P.clusterFromRpcUrl(undefined).cluster, "devnet");
  assert.equal(P.clusterFromRpcUrl("").cluster, "devnet");
  assert.equal(P.clusterFromRpcUrl("not a url").cluster, "devnet");
  assert.equal(P.clusterFromRpcUrl("https://devnet.helius-rpc.com/?api-key=x").cluster, "devnet");
  assert.equal(P.clusterFromRpcUrl("https://api.testnet.solana.com").query, "?cluster=testnet");
  const main = P.clusterFromRpcUrl("https://api.mainnet-beta.solana.com");
  assert.equal(main.cluster, "mainnet-beta");
  assert.equal(P.explorerTxUrlFor(SIG, main), `https://explorer.solana.com/tx/${SIG}`);
  const local = P.clusterFromRpcUrl("http://127.0.0.1:8899");
  assert.equal(local.cluster, "custom");
  assert.match(P.explorerTxUrlFor(SIG, local), /\?cluster=custom&customUrl=http%3A%2F%2F127\.0\.0\.1%3A8899$/);
});

test("app config builds Explorer links from the configured cluster, not a hardcoded string", () => {
  const cfg = read("lib/config.ts");
  assert.match(cfg, /export const CLUSTER = clusterFromRpcUrl\(SOLANA_RPC_URL\)/);
  assert.match(cfg, /explorerTxUrl = \(signature: string\) => explorerTxUrlFor\(signature, CLUSTER\)/);
  assert.doesNotMatch(cfg, /cluster=devnet/);
});

// ---- Outcome states ----------------------------------------------------------------------

test("a confirmed transaction exposes its actual, full signature", () => {
  const o = P.confirmedOutcome("Fund escrow", SIG, 1);
  assert.equal(o.status, "confirmed");
  assert.equal(P.isSuccessfulTransaction(o), true);
  assert.equal(P.proofSignature(o), SIG); // full value — what Copy and the link use
  assert.notEqual(P.shortSignature(SIG), SIG); // the display is shortened…
  assert.ok(P.shortSignature(SIG).startsWith(SIG.slice(0, 8)) && P.shortSignature(SIG).endsWith(SIG.slice(-8)));
});

test("pending is never a success and carries no signature", () => {
  const o = { status: "pending", label: "Fund escrow" } as const;
  assert.equal(P.isSuccessfulTransaction(o), false);
  assert.equal(P.proofSignature(o), null);
  assert.equal(P.proofSignature(null), null);
});

test("a failed transaction never shows a success state or a signature", () => {
  // e.g. sendAndConfirm's on-chain failure message, which mentions the signature in its text
  const err = new Error(`Transaction ${SIG} failed on-chain: custom program error`);
  const o = P.failedOutcome("Approve milestone 1", err, err.message, 1);
  assert.equal(o.status, "failed");
  assert.equal(P.isSuccessfulTransaction(o), false);
  assert.equal(P.proofSignature(o), null);
  const rejected = P.failedOutcome("Fund escrow", new Error("User rejected the request."), "User rejected", 1);
  assert.equal(P.proofSignature(rejected), null);
});

test("confirmed on-chain but not backend-verified is shown as unverified, not success", () => {
  const o = P.failedOutcome("Submit milestone 1", new P.BackendVerificationError(SIG, new Error("tx_not_confirmed")), "tx_not_confirmed", 1);
  assert.equal(o.status, "unverified");
  assert.equal(P.isSuccessfulTransaction(o), false);
  assert.equal(P.proofSignature(o), SIG);
});

test("something that is not a transaction signature is never presented as on-chain proof", () => {
  for (const bad of ["", "LOCAL-DEMO-UNSIGNED", "not-a-signature", "0".repeat(88), SIG.slice(0, 40)]) {
    const o = P.confirmedOutcome("Fund escrow", bad, 1);
    assert.equal(o.status, "failed", bad);
    assert.equal(P.proofSignature(o), null);
  }
  assert.equal(P.looksLikeTxSignature(SIG), true);
});

// ---- Wiring: every transaction action, and message signatures kept apart -------------------

test("every on-chain action kind is a ChainAction and is run through useEscrowAction", () => {
  const chain = read("lib/chain.ts");
  const ui = read("components/agreement/AgreementView.tsx") + read("components/agreement/MilestoneCard.tsx");
  for (const kind of ALL_ACTIONS) {
    assert.match(chain, new RegExp(`kind: "${kind}"`), `ChainAction ${kind}`);
    assert.match(ui, new RegExp(`run\\([\\s\\S]{0,160}kind: "${kind}"`), `UI runs ${kind}`);
  }
  // useEscrowAction is the single place outcomes are produced; the proof card renders them.
  const hook = read("components/agreement/useEscrowAction.ts");
  assert.match(hook, /runDevnetAction\([\s\S]*?\);\s*onUpdated\(updated\);[\s\S]*?setOutcome\(confirmedOutcome\(label, signature/);
  assert.match(hook, /setOutcome\(\{ status: "pending", label \}\)/);
  assert.match(hook, /setOutcome\(failedOutcome\(label, e, message/);
  assert.match(read("components/agreement/AgreementView.tsx"), /<TxProofCard outcome=\{outcome\} onDismiss=\{dismissOutcome\} \/>/);
});

test("confirmed but unverified → state is re-read from the chain, and the outcome stays failed", () => {
  // Regression: an unrecorded submit_milestone left the recorded milestone "Pending", so the client
  // never saw "Approve". The hook now re-syncs right away; it never reports the tx as verified.
  const hook = read("components/agreement/useEscrowAction.ts");
  assert.match(
    hook,
    /if \(e instanceof BackendVerificationError\) \{[\s\S]*?onUpdated\(await api\.sync\(token, agreement\.id\)\)[\s\S]*?\}\s*setError\([\s\S]*?setOutcome\(failedOutcome\(label, e, message/,
  );
  assert.doesNotMatch(hook.slice(hook.indexOf("catch (e)")), /confirmedOutcome/);
  // A stale recorded state is surfaced with a re-sync action instead of silently hiding actions.
  const view = read("components/agreement/AgreementView.tsx");
  assert.match(view, /mirrorBehindChain\(escrow, probe\.latest\?\.read \?\? null\)/);
  assert.match(view, /\{chainAhead && \([\s\S]*?onClick=\{sync\}/);
});

test("the signature is returned only after confirmation, then verified by the backend", () => {
  const chain = read("lib/chain.ts");
  assert.match(chain, /confirmTransaction\([\s\S]*?"confirmed"\);\s*if \(result\.value\.err\)[\s\S]*?throw[\s\S]*?return signature;/);
  assert.match(chain, /const signature = await sendAndConfirm\([\s\S]*?api\.postTx\(token, agreementId, signature\)[\s\S]*?throw new BackendVerificationError\(signature, e\)/);
});

test("copy and Explorer use the full signature; only the label is shortened", () => {
  const card = read("components/agreement/TxProofCard.tsx");
  assert.match(card, /<CopyButton value=\{signature\} \/>/);
  assert.match(card, /navigator\.clipboard\.writeText\(value\)/);
  assert.match(card, /href=\{explorerTxUrl\(signature\)\}/);
  assert.match(card, /View on Solana Explorer/);
  assert.match(card, /\{CLUSTER\.label\}/); // network badge
  assert.doesNotMatch(card, /CopyButton value=\{shortSignature/);
  assert.doesNotMatch(card, /explorerTxUrl\(shortSignature/);
});

test("wallet message signatures (sign-in, version approval) never get transaction treatment", () => {
  const auth = read("lib/auth.tsx");
  assert.doesNotMatch(auth, /txProof|TxSignature|explorerTxUrl|TxProofCard/);
  const view = read("components/agreement/AgreementView.tsx");
  // The approval handler signs a message and posts it to /approve — no outcome, no Explorer link.
  const approveFn = view.slice(view.indexOf("async function approve("), view.indexOf("async function", view.indexOf("async function approve(") + 10));
  assert.ok(approveFn.length > 0);
  assert.doesNotMatch(approveFn, /setOutcome|confirmedOutcome|explorerTxUrl|TxSignature|run\(/);
  assert.match(view, /wallet message signatures<\/strong> \(off-chain, free\) — not Solana transactions/);
  // History rows: simulated rows and rows without a signature never render a transaction link.
  assert.match(view, /t\.simulated \? \([\s\S]*?simulated, no transaction[\s\S]*?\) : t\.signature \? \([\s\S]*?<TxSignature signature=\{t\.signature\} \/>/);
});
