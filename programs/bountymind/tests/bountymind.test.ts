/**
 * BountyMind escrow tests — run in Solana Playground (beta.solpg.io) against Devnet.
 *
 * Playground globals used: pg (program, wallet, connection), web3, anchor, BN, assert.
 * The Playground wallet (pg.wallet) acts as the CLIENT and must be the mint authority of
 * MINT (the same address as ALLOWED_MINT in src/lib.rs).
 *
 * The freelancer and stranger are throwaway in-memory keypairs that exist only for this
 * test run and are never saved. The Playground wallet pays all fees; the stranger receives
 * 0.02 Devnet SOL so its unauthorized funding attempt fails on authorization, not on rent.
 *
 * Timed tests use the program minimum of 60-second periods and wait on the CHAIN clock,
 * so a full run takes roughly 6–7 minutes.
 *
 * Playground constraints this file respects:
 * - Run-time code is transpiled to ES5: no BigInt literals (use BigInt(0)) and no spreading
 *   of iterators/generators (only arrays may be spread).
 * - The runner refuses code containing the substrings "w-i-n-d-o-w", "g-l-o-b-a-l-T-h-i-s",
 *   "d-o-c-u-m-e-n-t", "l-o-c-a-t-i-o-n", "t-o-p" or "c-h-r-o-m-e" (written hyphenated
 *   here on purpose). Review/grace/revision durations are therefore called "periods".
 * - The editor types the file as a global script: use Playground's global sleep(ms), and
 *   no DOM globals (crypto, setTimeout) are declared for it.
 */

// ---- Configuration ---------------------------------------------------------------------
// Must equal ALLOWED_MINT in src/lib.rs (6-decimal Devnet test token, NOT real USDC).
const MINT = new web3.PublicKey("H7b6EsPkvpuq6AUgvBv8n6R5VX54UrDmXqeaFqeky7MC");

const TOKEN_PROGRAM_ID = new web3.PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM_ID = new web3.PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const WINDOW = 60; // program minimum, seconds
const ONE = 1_000_000; // 1 token in base units (6 decimals)

// ---- Helpers ---------------------------------------------------------------------------
const program = pg.program;
const connection = pg.connection;
const client = pg.wallet.publicKey;
const freelancer = web3.Keypair.generate();
const stranger = web3.Keypair.generate();

// `sleep(ms)` is a Playground global (redeclaring it here conflicts in the editor).

/**
 * n (<= 32) cryptographically random bytes. Keypair.generate() draws its 32-byte seed from a
 * CSPRNG; the seed is the first half of secretKey. Avoids the `crypto` global, which the
 * Playground editor does not declare (that made the old version infer `unknown[]`).
 */
function randomBytes(n: number): number[] {
  if (n > 32) throw new Error("randomBytes supports at most 32 bytes");
  const seed = web3.Keypair.generate().secretKey;
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(seed[i]);
  return out;
}
const nowSecs = () => Math.floor(Date.now() / 1000);

function ata(owner: web3.PublicKey, mint: web3.PublicKey = MINT): web3.PublicKey {
  return web3.PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()],
    ATA_PROGRAM_ID,
  )[0];
}

function createAtaIx(owner: web3.PublicKey, mint: web3.PublicKey = MINT) {
  return new web3.TransactionInstruction({
    programId: ATA_PROGRAM_ID,
    keys: [
      { pubkey: client, isSigner: true, isWritable: true },
      { pubkey: ata(owner, mint), isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: web3.SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]), // CreateIdempotent
  });
}

/**
 * u64 little-endian bytes of a non-negative safe integer. Avoids Buffer#writeBigUInt64LE:
 * Playground's `buffer` package types it as taking a number, but at run time it requires a
 * bigint (a number throws "Cannot mix BigInt and other types").
 */
function u64le(value: number): number[] {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`invalid u64 amount: ${value}`);
  const out: number[] = [];
  let v = value;
  for (let i = 0; i < 8; i++) {
    out.push(v % 256);
    v = Math.floor(v / 256);
  }
  return out;
}

function mintToIx(mint: web3.PublicKey, dest: web3.PublicKey, amount: number) {
  const data = Buffer.from([7, ...u64le(amount)]); // MintTo: tag 7, amount u64 LE (9 bytes)
  return new web3.TransactionInstruction({
    programId: TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: mint, isSigner: false, isWritable: true },
      { pubkey: dest, isSigner: false, isWritable: true },
      { pubkey: client, isSigner: true, isWritable: false },
    ],
    data,
  });
}

async function send(ixs: web3.TransactionInstruction[], signers: web3.Signer[] = []) {
  const tx = new web3.Transaction().add(...ixs);
  return web3.sendAndConfirmTransaction(connection, tx, [pg.wallet.keypair, ...signers], {
    commitment: "confirmed",
  });
}

async function createTestMint(): Promise<web3.PublicKey> {
  const mint = web3.Keypair.generate();
  const rent = await connection.getMinimumBalanceForRentExemption(82);
  const data = Buffer.alloc(35);
  data.writeUInt8(20, 0); // InitializeMint2
  data.writeUInt8(6, 1);
  client.toBuffer().copy(data, 2);
  data.writeUInt8(0, 34); // no freeze authority
  await send(
    [
      web3.SystemProgram.createAccount({
        fromPubkey: client,
        newAccountPubkey: mint.publicKey,
        lamports: rent,
        space: 82,
        programId: TOKEN_PROGRAM_ID,
      }),
      new web3.TransactionInstruction({
        programId: TOKEN_PROGRAM_ID,
        keys: [{ pubkey: mint.publicKey, isSigner: false, isWritable: true }],
        data,
      }),
    ],
    [mint],
  );
  return mint.publicKey;
}

async function balance(tokenAccount: web3.PublicKey): Promise<bigint> {
  const b = await connection.getTokenAccountBalance(tokenAccount, "confirmed");
  return BigInt(b.value.amount);
}

/**
 * The on-chain Clock the program reads (Clock::get().unix_timestamp), from the Clock sysvar.
 * Layout: slot u64 | epoch_start_timestamp i64 | epoch u64 | leader_schedule_epoch u64 |
 * unix_timestamp i64 (offset 32). Unlike getBlockTime, this never returns null or
 * "block not available", and never silently falls back to the local computer clock.
 */
async function chainTime(): Promise<number> {
  const info = await connection.getAccountInfo(web3.SYSVAR_CLOCK_PUBKEY, "confirmed");
  if (!info || info.data.length < 40) throw new Error("Clock sysvar unavailable");
  // i64 LE at offset 32 = low u32 + signed high i32 * 2^32 (exact for any realistic timestamp).
  const data = Buffer.from(info.data);
  return data.readUInt32LE(32) + data.readInt32LE(36) * 4294967296;
}

/** getTransaction can briefly return null right after confirmation on load-balanced RPCs. */
async function getConfirmedTx(sig: string) {
  for (let i = 0; i < 15; i++) {
    const tx = await connection.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    if (tx?.meta) return tx;
    await sleep(1_000);
  }
  throw new Error(`transaction ${sig} not available from the RPC`);
}

async function waitForChainTime(target: number) {
  for (;;) {
    const t = await chainTime();
    if (t > target + 2) return;
    await sleep(Math.min(10_000, Math.max(2_000, (target + 3 - t) * 1000)));
  }
}

async function expectError(p: Promise<unknown>, codes: string[]) {
  try {
    await p;
  } catch (e: any) {
    const text = `${String(e)} ${JSON.stringify(e?.logs ?? [])}`;
    assert.ok(
      codes.some((c) => text.includes(c)),
      `expected one of [${codes.join(", ")}], got: ${text.slice(0, 400)}`,
    );
    return;
  }
  assert.fail(`transaction succeeded but expected failure (${codes.join(", ")})`);
}

const statusOf = (s: object) => Object.keys(s)[0];

type Ctx = {
  escrow: web3.PublicKey;
  vault: web3.PublicKey;
  hash: number[];
  version: number;
  amounts: number[];
};

function escrowPda(agreementId: number[], owner = client): web3.PublicKey {
  return web3.PublicKey.findProgramAddressSync(
    [Buffer.from("escrow"), owner.toBuffer(), Buffer.from(agreementId)],
    program.programId,
  )[0];
}

function createArgs(opts: {
  amounts: (number | string)[];
  deadlines: number[];
  total?: number | string;
  freelancerKey?: web3.PublicKey;
  periodSecs?: number;
  hash?: number[];
  version?: number;
  criteriaCount?: number;
}) {
  const agreementId = randomBytes(16);
  const sum = opts.amounts.reduce((a, b) => a + BigInt(b), BigInt(0));
  return {
    agreementId,
    args: {
      agreementId,
      agreementHash: opts.hash ?? randomBytes(32),
      version: opts.version ?? 1,
      freelancer: opts.freelancerKey ?? freelancer.publicKey,
      totalAmount: new BN((opts.total ?? sum).toString()),
      reviewWindowSecs: new BN(opts.periodSecs ?? WINDOW),
      gracePeriodSecs: new BN(opts.periodSecs ?? WINDOW),
      revisionExtensionSecs: new BN(opts.periodSecs ?? WINDOW),
      milestones: opts.amounts.map((a, i) => ({
        amount: new BN(a.toString()),
        deadline: new BN(opts.deadlines[i] ?? opts.deadlines[0]),
        criteriaCount: opts.criteriaCount ?? 2,
      })),
    },
  };
}

function createIx(args: any, agreementId: number[], over: Record<string, web3.PublicKey> = {}) {
  const escrow = escrowPda(agreementId, over.client ?? client);
  const mint = over.mint ?? MINT;
  return program.methods.createAndFund(args).accounts({
    client: over.client ?? client,
    mint,
    escrow,
    vault: ata(escrow, mint),
    clientToken: over.clientToken ?? ata(client, mint),
    tokenProgram: TOKEN_PROGRAM_ID,
    associatedTokenProgram: ATA_PROGRAM_ID,
    systemProgram: web3.SystemProgram.programId,
  });
}

async function createEscrow(amounts: number[], deadlineOffset = 3600): Promise<Ctx> {
  // Chain clock, not the local computer clock (a skewed local clock would cause DeadlineInPast).
  const deadline = (await chainTime()) + deadlineOffset;
  const { agreementId, args } = createArgs({ amounts, deadlines: amounts.map(() => deadline) });
  await createIx(args, agreementId).rpc({ commitment: "confirmed" });
  const escrow = escrowPda(agreementId);
  return { escrow, vault: ata(escrow), hash: args.agreementHash, version: 1, amounts };
}

const accept = (c: Ctx, signer: web3.Keypair = freelancer, hash = c.hash, version = c.version) =>
  program.methods
    .acceptAgreement(hash, version)
    .accounts({ freelancer: signer.publicKey, escrow: c.escrow })
    .signers([signer])
    .rpc({ commitment: "confirmed" });

const submit = (c: Ctx, i: number, signer: web3.Keypair = freelancer) =>
  program.methods
    .submitMilestone(i, randomBytes(32))
    .accounts({ freelancer: signer.publicKey, escrow: c.escrow })
    .signers([signer])
    .rpc({ commitment: "confirmed" });

function payAccounts(c: Ctx, signer: web3.PublicKey, over: Record<string, web3.PublicKey> = {}) {
  return {
    signer,
    escrow: c.escrow,
    mint: over.mint ?? MINT,
    vault: over.vault ?? c.vault,
    freelancerToken: over.freelancerToken ?? ata(freelancer.publicKey),
    tokenProgram: TOKEN_PROGRAM_ID,
  };
}

const approve = (c: Ctx, i: number, signer?: web3.Keypair, over: Record<string, web3.PublicKey> = {}) =>
  program.methods
    .approveMilestone(i)
    .accounts(payAccounts(c, signer ? signer.publicKey : client, over))
    .signers(signer ? [signer] : [])
    .rpc({ commitment: "confirmed" });

const claim = (c: Ctx, i: number, signer: web3.Keypair = freelancer) =>
  program.methods
    .claimAfterTimeout(i)
    .accounts(payAccounts(c, signer.publicKey))
    .signers([signer])
    .rpc({ commitment: "confirmed" });

const reject = (c: Ctx, i: number, criterion = 0, signer?: web3.Keypair) =>
  program.methods
    .rejectMilestone(i, criterion, randomBytes(32))
    .accounts({ client: signer ? signer.publicKey : client, escrow: c.escrow })
    .signers(signer ? [signer] : [])
    .rpc({ commitment: "confirmed" });

function refundAccounts(c: Ctx, signer: web3.PublicKey) {
  return {
    client: signer,
    escrow: c.escrow,
    mint: MINT,
    vault: c.vault,
    clientToken: ata(client),
    tokenProgram: TOKEN_PROGRAM_ID,
  };
}

const reclaim = (c: Ctx, i: number, signer?: web3.Keypair) =>
  program.methods
    .reclaimExpired(i)
    .accounts(refundAccounts(c, signer ? signer.publicKey : client))
    .signers(signer ? [signer] : [])
    .rpc({ commitment: "confirmed" });

const cancel = (c: Ctx, signer?: web3.Keypair) =>
  program.methods
    .cancelBeforeAccept()
    .accounts(refundAccounts(c, signer ? signer.publicKey : client))
    .signers(signer ? [signer] : [])
    .rpc({ commitment: "confirmed" });

// Explicit "confirmed": reads must see the transactions the tests just confirmed.
const fetchEscrow = (c: Ctx) => program.account.escrow.fetch(c.escrow, "confirmed");

/** Invariant: vault balance == sum of unsettled (Pending/Submitted/Disputed) milestones. */
async function assertVaultInvariant(c: Ctx) {
  const e: any = await fetchEscrow(c);
  let unsettled = BigInt(0);
  for (let i = 0; i < e.milestoneCount; i++) {
    const s = statusOf(e.milestones[i].status);
    if (s !== "paid" && s !== "refunded") unsettled += BigInt(e.milestones[i].amount.toString());
  }
  assert.equal((await balance(c.vault)).toString(), unsettled.toString(), "vault invariant");
}

const UNAUTH = ["Unauthorized", "ConstraintHasOne", "ConstraintSeeds"];

// ---- Security-test helpers ---------------------------------------------------------------
type Over = Record<string, web3.PublicKey>;

const TOKEN_2022_PROGRAM_ID = new web3.PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const WRONG_PROGRAM = ["InvalidProgramId", "IncorrectProgramId", "incorrect program id"];
const WRONG_VAULT = ["ConstraintTokenOwner", "ConstraintAssociated", "ConstraintTokenMint"];
const WRONG_MINT = ["InvalidMint", "ConstraintHasOne"];
const ALREADY_EXISTS = ["already in use"];

/** Raw data of each account ("missing" if absent). Token account data includes the balance. */
async function snapshot(keys: web3.PublicKey[]): Promise<string[]> {
  const infos = await connection.getMultipleAccountsInfo(keys, "confirmed");
  return infos.map((i) => (i ? Buffer.from(i.data).toString("base64") : "missing"));
}

/** The instruction must fail with one of `codes` AND leave every watched account unchanged. */
async function expectRejected(run: () => Promise<unknown>, codes: string[], watch: web3.PublicKey[]) {
  const before = await snapshot(watch);
  await expectError(run(), codes);
  assert.deepEqual(await snapshot(watch), before, `accounts changed after a rejected call (${codes.join(", ")})`);
}

/** Escrow state and vault of each context plus every party's token account for MINT. */
const watched = (...cs: Ctx[]) => [
  ...cs.flatMap((c) => [c.escrow, c.vault]),
  ata(client),
  ata(freelancer.publicKey),
  ata(stranger.publicKey),
];

function createWith(args: any, agreementId: number[], over: Over = {}) {
  const escrow = escrowPda(agreementId);
  return program.methods
    .createAndFund(args)
    .accounts({
      client,
      mint: MINT,
      escrow,
      vault: ata(escrow),
      clientToken: ata(client),
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ATA_PROGRAM_ID,
      systemProgram: web3.SystemProgram.programId,
      ...over,
    })
    .rpc({ commitment: "confirmed" });
}

const approveWith = (c: Ctx, i: number, over: Over = {}) =>
  program.methods
    .approveMilestone(i)
    .accounts({ ...payAccounts(c, client, over), ...over })
    .rpc({ commitment: "confirmed" });

const claimWith = (c: Ctx, i: number, over: Over = {}) =>
  program.methods
    .claimAfterTimeout(i)
    .accounts({ ...payAccounts(c, freelancer.publicKey, over), ...over })
    .signers([freelancer])
    .rpc({ commitment: "confirmed" });

function refundWith(kind: "cancel" | "reclaim", c: Ctx, i: number, over: Over = {}) {
  const accounts = { ...refundAccounts(c, client), ...over };
  // Separate calls: with Playground's IDL-typed `pg.program`, the two builders have different
  // types, and calling a method on their union may not type-check.
  return kind === "cancel"
    ? program.methods.cancelBeforeAccept().accounts(accounts).rpc({ commitment: "confirmed" })
    : program.methods.reclaimExpired(i).accounts(accounts).rpc({ commitment: "confirmed" });
}

// ---- Tests -----------------------------------------------------------------------------
describe("BountyMind escrow", () => {
  // Timed escrows are created first so their periods elapse while other tests run.
  let timed: Ctx; // 3 milestones: approve / timeout-claim / reclaim -> Completed
  let disputed: Ctx; // 1 milestone: two rejections -> Disputed
  let late: Ctx; // 1 milestone: late submission after deadline + grace

  it("setup: mint is configured and token accounts are funded", async function () {
    this.timeout(120_000);
    assert.ok(
      !MINT.equals(web3.SystemProgram.programId),
      "Set MINT here and ALLOWED_MINT in src/lib.rs to the Devnet test mint first",
    );
    await send([
      createAtaIx(client),
      createAtaIx(freelancer.publicKey),
      createAtaIx(stranger.publicKey),
      mintToIx(MINT, ata(client), 1_000 * ONE),
      web3.SystemProgram.transfer({
        fromPubkey: client,
        toPubkey: stranger.publicKey,
        lamports: 0.02 * web3.LAMPORTS_PER_SOL,
      }),
    ]);
    assert.ok((await balance(ata(client))) >= BigInt(1_000 * ONE));
  });

  it("timed escrows: create, accept and run steps before the periods end", async function () {
    this.timeout(240_000);
    timed = await createEscrow([1 * ONE, 2 * ONE, 3 * ONE], 30);
    disputed = await createEscrow([1 * ONE], 30);
    late = await createEscrow([1 * ONE], 30);
    await accept(timed);
    await accept(disputed);
    await accept(late);

    // timed m0: submitted, early claim must fail (test 4)
    await submit(timed, 0);
    await expectError(claim(timed, 0), ["ReviewWindowOpen"]);
    // timed m1: never submitted -> claim fails (test 5), early reclaim fails (test 7)
    await expectError(claim(timed, 1), ["InvalidMilestoneState"]);
    await expectError(reclaim(timed, 1), ["ReclaimTooEarly"]);
    // timed m0 is Submitted -> reclaim fails (test 6)
    await expectError(reclaim(timed, 0), ["InvalidMilestoneState"]);
    // timed m2: submit + approve; approve twice (test 2); approve then claim (test 3)
    await submit(timed, 2);
    const before = await balance(ata(freelancer.publicKey));
    await approve(timed, 2);
    assert.equal((await balance(ata(freelancer.publicKey))) - before, BigInt(3 * ONE));
    await expectError(approve(timed, 2), ["InvalidMilestoneState"]);
    await expectError(claim(timed, 2), ["InvalidMilestoneState"]);
    await assertVaultInvariant(timed);

    // disputed: reject #1 extends deadline, reject #2 -> Disputed, no 3rd rejection (test 9)
    await submit(disputed, 0);
    const d0: any = await fetchEscrow(disputed);
    await reject(disputed, 0, 1);
    const d1: any = await fetchEscrow(disputed);
    assert.equal(statusOf(d1.milestones[0].status), "pending");
    assert.equal(d1.milestones[0].rejectionCount, 1);
    assert.equal(d1.milestones[0].rejectedCriterion, 1);
    assert.ok(
      d1.milestones[0].deadline.toNumber() > d0.milestones[0].deadline.toNumber(),
      "rejection near the deadline must extend it by the revision period",
    );
    await submit(disputed, 0);
    await reject(disputed, 0, 0);
    const d2: any = await fetchEscrow(disputed);
    assert.equal(statusOf(d2.milestones[0].status), "disputed");
    await expectError(reject(disputed, 0, 0), ["InvalidMilestoneState"]);
    await expectError(submit(disputed, 0), ["InvalidMilestoneState"]);
    await expectError(approve(disputed, 0), ["InvalidMilestoneState"]);
    await assertVaultInvariant(disputed);
  });

  // ---- Security tests -------------------------------------------------------------------
  // Every rejected call is checked with expectRejected: expected error AND no change to the
  // escrow state, the vault, or any party's token account.
  let otherMint: web3.PublicKey; // second 6-decimal mint that is NOT the allowed mint
  let sec: Ctx; // 2 milestones: m1 approved now, m0 claimed after its review period
  let revised: Ctx; // 1 milestone: rejected once, reclaimed after the EXTENDED deadline + grace
  let ext: Ctx; // 1 milestone: late submit + reject, so original boundary < extended boundary

  it("security: state transitions, revision extension and pre-boundary checks", async function () {
    this.timeout(240_000);
    otherMint = await createTestMint();
    await send([
      createAtaIx(client, otherMint),
      createAtaIx(freelancer.publicKey, otherMint),
      mintToIx(otherMint, ata(client, otherMint), 10 * ONE),
    ]);

    sec = await createEscrow([ONE, 2 * ONE], 30);
    revised = await createEscrow([ONE], 30);
    ext = await createEscrow([ONE], 30);
    await accept(sec);
    await accept(revised);
    await accept(ext);
    const w = watched(sec);

    // Paid milestone: cannot be approved, rejected, resubmitted or reclaimed.
    await submit(sec, 1);
    await approve(sec, 1);
    await expectRejected(() => approve(sec, 1), ["InvalidMilestoneState"], w);
    await expectRejected(() => reject(sec, 1), ["InvalidMilestoneState"], w);
    await expectRejected(() => submit(sec, 1), ["InvalidMilestoneState"], w);
    await expectRejected(() => reclaim(sec, 1), ["InvalidMilestoneState"], w);

    // Pending milestone: cannot be rejected or approved. Submitted: cannot be submitted again.
    await expectRejected(() => reject(sec, 0), ["InvalidMilestoneState"], w);
    await expectRejected(() => approve(sec, 0), ["InvalidMilestoneState"], w);
    await submit(sec, 0);
    await expectRejected(() => submit(sec, 0), ["InvalidMilestoneState"], w);
    // Before review_end: timeout claim refused.
    await expectRejected(() => claimWith(sec, 0), ["ReviewWindowOpen"], w);

    // First rejection: Pending again, deadline >= rejection time + revision period.
    const wr = watched(revised);
    await submit(revised, 0);
    const before: any = await fetchEscrow(revised);
    // The reject executes at or after this chain time, so its revision deadline is >= this + WINDOW.
    const rejectedAt = await chainTime();
    await reject(revised, 0, 1);
    const m: any = (await fetchEscrow(revised)).milestones[0];
    assert.equal(statusOf(m.status), "pending");
    assert.equal(m.rejectionCount, 1);
    assert.ok(m.deadline.toNumber() >= before.milestones[0].deadline.toNumber(), "deadline never shrinks");
    assert.ok(m.deadline.toNumber() >= rejectedAt + WINDOW - 2, "revision period is guaranteed after a rejection");
    // Before extended deadline + grace: reclaim refused. Pending: cannot be claimed or approved.
    await expectRejected(() => reclaim(revised, 0), ["ReclaimTooEarly"], wr);
    await expectRejected(() => claimWith(revised, 0), ["InvalidMilestoneState"], wr);
    await expectRejected(() => approve(revised, 0), ["InvalidMilestoneState"], wr);

    await assertVaultInvariant(sec);
    await assertVaultInvariant(revised);
  });

  it("security: cancel and approve cannot redirect funds or mix escrows", async function () {
    this.timeout(240_000);
    const a = await createEscrow([ONE, ONE]); // stays AwaitingAcceptance: cancel paths
    const b = await createEscrow([2 * ONE]); // separate escrow whose vault must never serve a
    const w = watched(a, b);
    const cancelA = (over: Over = {}) => refundWith("cancel", a, 0, over);

    // Wrong refund recipient.
    await expectRejected(() => cancelA({ clientToken: ata(stranger.publicKey) }), ["InvalidRecipient"], w);
    await expectRejected(() => cancelA({ clientToken: ata(freelancer.publicKey) }), ["InvalidRecipient"], w);
    // Another escrow's funded vault (distinct account, so no field receives the same account twice).
    await expectRejected(() => cancelA({ clientToken: b.vault }), ["InvalidRecipient"], w);
    await expectRejected(() => cancelA({ clientToken: ata(client, otherMint) }), ["ConstraintTokenMint"], w);
    // Escrow isolation / wrong vault, wrong mint, wrong token program.
    await expectRejected(() => cancelA({ vault: b.vault }), WRONG_VAULT, w);
    await expectRejected(() => cancelA({ vault: ata(client) }), WRONG_VAULT, w);
    await expectRejected(() => cancelA({ mint: otherMint }), WRONG_MINT, w);
    await expectRejected(() => cancelA({ tokenProgram: TOKEN_2022_PROGRAM_ID }), WRONG_PROGRAM, w);
    await expectRejected(() => cancelA({ tokenProgram: web3.SystemProgram.programId }), WRONG_PROGRAM, w);
    // Correct accounts: the full deposit returns to the client, exactly once.
    const clientBefore = await balance(ata(client));
    await cancelA();
    assert.equal((await balance(ata(client))) - clientBefore, BigInt(2 * ONE));
    assert.equal(statusOf((await fetchEscrow(a)).status), "cancelled");
    assert.equal((await balance(a.vault)).toString(), "0");
    await expectRejected(() => cancelA(), ["InvalidEscrowStatus"], w);
    await expectRejected(() => refundWith("reclaim", a, 0), ["InvalidEscrowStatus"], w);
    await expectRejected(() => submit(a, 0), ["InvalidEscrowStatus"], w);

    // Approve on b: wrong recipient / vault / mint / token program.
    await accept(b);
    await submit(b, 0);
    const payB = (over: Over = {}) => approveWith(b, 0, over);
    await expectRejected(() => payB({ freelancerToken: ata(client) }), ["InvalidRecipient"], w);
    // Another escrow's vault (escrow-owned, distinct from b.vault).
    await expectRejected(() => payB({ freelancerToken: a.vault }), ["InvalidRecipient"], w);
    await expectRejected(() => payB({ freelancerToken: ata(freelancer.publicKey, otherMint) }), ["ConstraintTokenMint"], w);
    await expectRejected(() => payB({ vault: a.vault }), WRONG_VAULT, w);
    await expectRejected(() => payB({ mint: otherMint }), WRONG_MINT, w);
    await expectRejected(() => payB({ tokenProgram: TOKEN_2022_PROGRAM_ID }), WRONG_PROGRAM, w);
    // Correct accounts: paid exactly once.
    const freelancerBefore = await balance(ata(freelancer.publicKey));
    await payB();
    assert.equal((await balance(ata(freelancer.publicKey))) - freelancerBefore, BigInt(2 * ONE));
    await expectRejected(() => payB(), ["InvalidEscrowStatus"], w);
    assert.equal((await balance(b.vault)).toString(), "0");
  });

  it("security: duplicate agreements, invalid indexes, zero hashes, wrong programs", async function () {
    this.timeout(240_000);
    const deadline = nowSecs() + 3600;
    const { agreementId, args } = createArgs({ amounts: [ONE, ONE], deadlines: [deadline] });
    await createWith(args, agreementId);
    const escrow = escrowPda(agreementId);
    const e: Ctx = { escrow, vault: ata(escrow), hash: args.agreementHash, version: 1, amounts: [ONE, ONE] };
    const w = watched(e);

    // Same agreement id again, identical or different terms: the existing escrow is untouched.
    await expectRejected(() => createWith(args, agreementId), ALREADY_EXISTS, w);
    const other = createArgs({ amounts: [5 * ONE], deadlines: [deadline] });
    await expectRejected(() => createWith({ ...other.args, agreementId }, agreementId), ALREADY_EXISTS, w);

    // Wrong token / associated-token program on creation: nothing is created or moved.
    const t = createArgs({ amounts: [ONE], deadlines: [deadline] });
    const tEscrow = escrowPda(t.agreementId);
    const wt = [tEscrow, ata(tEscrow), ata(client)];
    await expectRejected(() => createWith(t.args, t.agreementId, { tokenProgram: TOKEN_2022_PROGRAM_ID }), WRONG_PROGRAM, wt);
    await expectRejected(
      () => createWith(t.args, t.agreementId, { associatedTokenProgram: web3.SystemProgram.programId }),
      WRONG_PROGRAM,
      wt,
    );

    // Invalid milestone indexes (escrow has 2 milestones: 0 and 1).
    await accept(e);
    for (const i of [2, 5, 255]) {
      await expectRejected(() => submit(e, i), ["InvalidMilestoneIndex"], w);
    }
    // Zero submission hash.
    const zero = new Array(32).fill(0);
    await expectRejected(
      () =>
        program.methods
          .submitMilestone(0, zero)
          .accounts({ freelancer: freelancer.publicKey, escrow: e.escrow })
          .signers([freelancer])
          .rpc({ commitment: "confirmed" }),
      ["InvalidHash"],
      w,
    );
    await submit(e, 0);
    await expectRejected(() => approve(e, 2), ["InvalidMilestoneIndex"], w);
    await expectRejected(() => reject(e, 255), ["InvalidMilestoneIndex"], w);
    await expectRejected(() => claimWith(e, 2), ["InvalidMilestoneIndex"], w);
    await expectRejected(() => reclaim(e, 2), ["InvalidMilestoneIndex"], w);
    // Zero rejection-reason hash.
    await expectRejected(
      () =>
        program.methods
          .rejectMilestone(0, 0, zero)
          .accounts({ client, escrow: e.escrow })
          .rpc({ commitment: "confirmed" }),
      ["InvalidHash"],
      w,
    );
    await assertVaultInvariant(e);
  });

  it("security: reclaim refused after the ORIGINAL boundary but before the EXTENDED one", async function () {
    this.timeout(300_000);
    // Chain-time margins. LAG covers a simulation bank behind the confirmed clock (e.g. a
    // finalized preflight commitment); SAFETY keeps the attempt well before the extended boundary.
    const LAG = 20;
    const SAFETY = 15;
    const wx = watched(ext);
    const originalDeadline = (await fetchEscrow(ext)).milestones[0].deadline.toNumber();
    const originalBoundary = originalDeadline + WINDOW; // reclaim would be allowed after this without a revision

    // Submit only after the original deadline (late submission is allowed), so the rejection's
    // revision period (now + WINDOW) must end after the original deadline + grace.
    await waitForChainTime(originalDeadline);
    await submit(ext, 0);
    await reject(ext, 0, 0);
    const m: any = (await fetchEscrow(ext)).milestones[0];
    assert.equal(statusOf(m.status), "pending");
    const revisedDeadline = m.deadline.toNumber();
    const extendedBoundary = revisedDeadline + WINDOW;
    assert.ok(
      revisedDeadline > originalBoundary,
      `revised deadline ${revisedDeadline} must be later than original deadline + grace ${originalBoundary}`,
    );

    // Between the boundaries: without the revision rule this reclaim would succeed.
    await waitForChainTime(originalBoundary + LAG);
    const now = await chainTime();
    assert.ok(
      now > originalBoundary + LAG && now + SAFETY < extendedBoundary,
      `Devnet timing margin lost (chain ${now}, original ${originalBoundary}, extended ${extendedBoundary}); re-run`,
    );
    await expectRejected(() => reclaim(ext, 0), ["ReclaimTooEarly"], wx);
    await assertVaultInvariant(ext);
  });

  it("create_and_fund rejects invalid terms (tests 8, 15)", async function () {
    this.timeout(180_000);
    const chainNow = await chainTime();
    const future = chainNow + 3600;
    const cases: [any, string[]][] = [
      [{ amounts: [ONE], deadlines: [future], freelancerKey: client }, ["SameParty"]],
      [{ amounts: [0], deadlines: [future] }, ["ZeroAmount"]],
      [{ amounts: [ONE, ONE], deadlines: [future], total: 3 * ONE }, ["AmountMismatch"]],
      [{ amounts: ["18446744073709551615", 1], deadlines: [future], total: 1 }, ["Overflow"]],
      [{ amounts: [1, 1, 1, 1, 1, 1], deadlines: [future] }, ["InvalidMilestoneCount"]],
      [{ amounts: [], deadlines: [future], total: 1 }, ["InvalidMilestoneCount"]],
      [{ amounts: [ONE], deadlines: [future], periodSecs: 59 }, ["InvalidWindow"]],
      [{ amounts: [ONE], deadlines: [chainNow - 10] }, ["DeadlineInPast"]],
      [{ amounts: [ONE], deadlines: [future], hash: new Array(32).fill(0) }, ["InvalidHash"]],
      [{ amounts: [ONE], deadlines: [future], version: 0 }, ["InvalidVersion"]],
      [{ amounts: [ONE], deadlines: [nowSecs() + 6 * 365 * 86400] }, ["DeadlineTooFar"]],
      [{ amounts: [ONE], deadlines: [future], criteriaCount: 0 }, ["InvalidCriteriaCount"]],
      [{ amounts: [ONE], deadlines: [future], criteriaCount: 11 }, ["InvalidCriteriaCount"]],
    ];
    for (const [opts, codes] of cases) {
      const { agreementId, args } = createArgs(opts);
      await expectError(createIx(args, agreementId).rpc(), codes);
    }

    // Wrong mint (test 8): a different 6-decimal mint is refused.
    const wrongMint = await createTestMint();
    await send([createAtaIx(client, wrongMint), mintToIx(wrongMint, ata(client, wrongMint), 10 * ONE)]);
    const w = createArgs({ amounts: [ONE], deadlines: [future] });
    await expectError(
      createIx(w.args, w.agreementId, { mint: wrongMint }).rpc(),
      ["InvalidMint", "ConstraintAddress"],
    );

    // Only the client can fund from the client's token account.
    const s = createArgs({ amounts: [ONE], deadlines: [future] });
    await expectError(
      createIx(s.args, s.agreementId, { client: stranger.publicKey, clientToken: ata(client) })
        .signers([stranger])
        .rpc(),
      ["ConstraintTokenOwner", "custom program error: 0x4"],
    );
  });

  it("every instruction rejects the wrong signer (tests 1, 13, 14)", async function () {
    this.timeout(180_000);
    const e = await createEscrow([ONE, ONE]);
    await expectError(accept(e, stranger), UNAUTH);
    // test 13: the client cannot accept as freelancer
    await expectError(
      program.methods
        .acceptAgreement(e.hash, 1)
        .accounts({ freelancer: client, escrow: e.escrow })
        .rpc(),
      UNAUTH,
    );
    await expectError(cancel(e, freelancer), UNAUTH);
    await expectError(cancel(e, stranger), UNAUTH);
    await accept(e);
    await expectError(
      program.methods
        .submitMilestone(0, randomBytes(32))
        .accounts({ freelancer: client, escrow: e.escrow })
        .rpc(),
      UNAUTH,
    );
    await expectError(submit(e, 0, stranger), UNAUTH);
    await submit(e, 0);
    // test 14: the freelancer cannot approve as client
    await expectError(approve(e, 0, freelancer), UNAUTH);
    await expectError(approve(e, 0, stranger), UNAUTH);
    await expectError(reject(e, 0, 0, freelancer), UNAUTH);
    await expectError(reject(e, 0, 0, stranger), UNAUTH);
    // The cited criterion must exist: this milestone has 2 criteria (indexes 0 and 1).
    await expectError(reject(e, 0, 2), ["InvalidCriterion"]);
    await expectError(
      program.methods.claimAfterTimeout(0).accounts(payAccounts(e, client)).rpc(),
      UNAUTH,
    );
    await expectError(claim(e, 0, stranger), UNAUTH);
    await expectError(reclaim(e, 1, freelancer), UNAUTH);
    await expectError(reclaim(e, 1, stranger), UNAUTH);

    // Fake vault / wrong mint / wrong recipient on a payout (test 8)
    await expectError(approve(e, 0, undefined, { vault: ata(client) }), [
      "ConstraintAssociated",
      "ConstraintTokenOwner",
    ]);
    const otherMint = await createTestMint();
    await expectError(approve(e, 0, undefined, { mint: otherMint }), ["InvalidMint", "ConstraintHasOne"]);
    await expectError(approve(e, 0, undefined, { freelancerToken: ata(stranger.publicKey) }), [
      "InvalidRecipient",
    ]);
    await assertVaultInvariant(e);
  });

  it("accept requires the exact hash and version (test 11); no cancel after accept", async function () {
    this.timeout(120_000);
    const e = await createEscrow([ONE]);
    await expectError(accept(e, freelancer, randomBytes(32)), ["HashMismatch"]);
    await expectError(accept(e, freelancer, e.hash, 2), ["VersionMismatch"]);
    await expectError(submit(e, 0), ["InvalidEscrowStatus"]);
    await accept(e);
    const s: any = await fetchEscrow(e);
    assert.equal(statusOf(s.status), "active");
    await expectError(accept(e), ["InvalidEscrowStatus"]);
    await expectError(cancel(e), ["InvalidEscrowStatus"]);
  });

  it("cancel before accept refunds the full deposit (test 17)", async function () {
    this.timeout(120_000);
    const before = await balance(ata(client));
    const e = await createEscrow([2 * ONE, 3 * ONE]);
    assert.equal((await balance(e.vault)).toString(), (5 * ONE).toString());
    await cancel(e);
    assert.equal((await balance(ata(client))).toString(), before.toString());
    assert.equal((await balance(e.vault)).toString(), "0");
    const s: any = await fetchEscrow(e);
    assert.equal(statusOf(s.status), "cancelled");
    await expectError(accept(e), ["InvalidEscrowStatus"]);
    await expectError(cancel(e), ["InvalidEscrowStatus"]);
  });

  it("events are emitted for state transitions", async function () {
    this.timeout(120_000);
    const deadline = nowSecs() + 3600;
    const { agreementId, args } = createArgs({ amounts: [ONE], deadlines: [deadline] });
    const sig = await createIx(args, agreementId).rpc({ commitment: "confirmed" });
    const tx = await getConfirmedTx(sig);
    const parser = new anchor.EventParser(program.programId, program.coder);
    // Array.from, not `[...generator]`: under Playground's ES5 transpile the spread silently
    // produces an empty array, while the native Array.from call is left untouched.
    const names: string[] = Array.from(parser.parseLogs(tx.meta!.logMessages ?? [])).map((ev) => ev.name);
    assert.ok(names.includes("EscrowCreated"), `events: ${names.join(",")}`);
  });

  it("after the periods elapse: timeout claim, reclaim, frozen dispute, late submit (tests 10, 12, 16, 18)", async function () {
    this.timeout(420_000);
    const t: any = await fetchEscrow(timed);
    const d: any = await fetchEscrow(disputed);
    const l: any = await fetchEscrow(late);
    const target = Math.max(
      t.milestones[0].submittedAt.toNumber() + WINDOW,
      t.milestones[1].deadline.toNumber() + WINDOW,
      d.milestones[0].deadline.toNumber() + WINDOW,
      l.milestones[0].deadline.toNumber() + WINDOW,
    );
    await waitForChainTime(target);

    // test 10: rejection after the review period fails
    await expectError(reject(timed, 0), ["ReviewWindowClosed"]);

    // timeout claim pays the freelancer
    const fBefore = await balance(ata(freelancer.publicKey));
    await claim(timed, 0);
    assert.equal((await balance(ata(freelancer.publicKey))) - fBefore, BigInt(ONE));
    await assertVaultInvariant(timed);

    // reclaim of the never-submitted milestone refunds the client
    const cBefore = await balance(ata(client));
    await reclaim(timed, 1);
    assert.equal((await balance(ata(client))) - cBefore, BigInt(2 * ONE));

    // test 18: all milestones settled -> Completed, vault empty (test 16)
    const done: any = await fetchEscrow(timed);
    assert.equal(statusOf(done.status), "completed");
    assert.equal((await balance(timed.vault)).toString(), "0");
    await expectError(submit(timed, 1), ["InvalidEscrowStatus"]);

    // test 12: disputed funds stay frozen after every period has passed
    await expectError(claim(disputed, 0), ["InvalidMilestoneState"]);
    await expectError(reclaim(disputed, 0), ["InvalidMilestoneState"]);
    await expectError(approve(disputed, 0), ["InvalidMilestoneState"]);
    assert.equal((await balance(disputed.vault)).toString(), ONE.toString());
    await assertVaultInvariant(disputed);

    // late submission is allowed until the client reclaims; then reclaim is refused
    await submit(late, 0);
    await expectError(reclaim(late, 0), ["InvalidMilestoneState"]);
    await assertVaultInvariant(late);
  });

  it("security: after the periods, claim/reclaim cannot be redirected; disputed funds stay frozen", async function () {
    this.timeout(420_000);
    const s: any = await fetchEscrow(sec);
    const r: any = await fetchEscrow(revised);
    const x: any = await fetchEscrow(ext);
    await waitForChainTime(
      Math.max(
        s.milestones[0].submittedAt.toNumber() + WINDOW,
        r.milestones[0].deadline.toNumber() + WINDOW,
        x.milestones[0].deadline.toNumber() + WINDOW,
      ),
    );
    const w = watched(sec, revised, ext);

    // claim_after_timeout (sec m0): the review period has passed, so only the bad account can fail it.
    const claimSec = (over: Over = {}) => claimWith(sec, 0, over);
    await expectRejected(() => claimSec({ freelancerToken: ata(stranger.publicKey) }), ["InvalidRecipient"], w);
    await expectRejected(() => claimSec({ freelancerToken: ata(client) }), ["InvalidRecipient"], w);
    // Another escrow's funded vault (distinct from sec.vault).
    await expectRejected(() => claimSec({ freelancerToken: revised.vault }), ["InvalidRecipient"], w);
    await expectRejected(() => claimSec({ freelancerToken: ata(freelancer.publicKey, otherMint) }), ["ConstraintTokenMint"], w);
    await expectRejected(() => claimSec({ vault: revised.vault }), WRONG_VAULT, w);
    await expectRejected(() => claimSec({ mint: otherMint }), WRONG_MINT, w);
    await expectRejected(() => claimSec({ tokenProgram: TOKEN_2022_PROGRAM_ID }), WRONG_PROGRAM, w);
    // After review_end: rejection closed.
    await expectRejected(() => reject(sec, 0), ["ReviewWindowClosed"], w);
    const freelancerBefore = await balance(ata(freelancer.publicKey));
    await claimSec();
    assert.equal((await balance(ata(freelancer.publicKey))) - freelancerBefore, BigInt(ONE));
    assert.equal(statusOf((await fetchEscrow(sec)).status), "completed");
    assert.equal((await balance(sec.vault)).toString(), "0");
    await expectRejected(() => claimSec(), ["InvalidEscrowStatus"], w);
    await expectRejected(() => approve(sec, 0), ["InvalidEscrowStatus"], w);

    // reclaim_expired (revised m0) after the EXTENDED deadline + grace.
    const reclaimRev = (over: Over = {}) => refundWith("reclaim", revised, 0, over);
    await expectRejected(() => reclaimRev({ clientToken: ata(stranger.publicKey) }), ["InvalidRecipient"], w);
    await expectRejected(() => reclaimRev({ clientToken: ata(freelancer.publicKey) }), ["InvalidRecipient"], w);
    // Another escrow's funded vault (distinct from revised.vault).
    await expectRejected(() => reclaimRev({ clientToken: ext.vault }), ["InvalidRecipient"], w);
    await expectRejected(() => reclaimRev({ clientToken: ata(client, otherMint) }), ["ConstraintTokenMint"], w);
    await expectRejected(() => reclaimRev({ vault: sec.vault }), WRONG_VAULT, w);
    await expectRejected(() => reclaimRev({ mint: otherMint }), WRONG_MINT, w);
    await expectRejected(() => reclaimRev({ tokenProgram: TOKEN_2022_PROGRAM_ID }), WRONG_PROGRAM, w);
    const clientBefore = await balance(ata(client));
    await reclaimRev();
    assert.equal((await balance(ata(client))) - clientBefore, BigInt(ONE));
    assert.equal(statusOf((await fetchEscrow(revised)).status), "completed");
    assert.equal((await balance(revised.vault)).toString(), "0");
    await expectRejected(() => reclaimRev(), ["InvalidEscrowStatus"], w);
    await expectRejected(() => submit(revised, 0), ["InvalidEscrowStatus"], w);

    // ext: after the EXTENDED boundary the same reclaim (refused earlier) succeeds, exactly once.
    const extClientBefore = await balance(ata(client));
    await reclaim(ext, 0);
    assert.equal((await balance(ata(client))) - extClientBefore, BigInt(ONE));
    assert.equal(statusOf((await fetchEscrow(ext)).status), "completed");
    assert.equal((await balance(ext.vault)).toString(), "0");
    await expectRejected(() => reclaim(ext, 0), ["InvalidEscrowStatus"], w);

    // Disputed: no path moves the frozen funds, including cancel.
    const wd = watched(disputed);
    await expectRejected(() => refundWith("cancel", disputed, 0), ["InvalidEscrowStatus"], wd);
    await expectRejected(() => refundWith("reclaim", disputed, 0), ["InvalidMilestoneState"], wd);
    await expectRejected(() => claimWith(disputed, 0), ["InvalidMilestoneState"], wd);
    await expectRejected(() => approveWith(disputed, 0), ["InvalidMilestoneState"], wd);
    await expectRejected(() => reject(disputed, 0), ["InvalidMilestoneState"], wd);
    assert.equal((await balance(disputed.vault)).toString(), ONE.toString());
  });
});
