# BountyMind architecture

> AI clarifies the agreement. The smart contract enforces payment rules. Humans make decisions.

BountyMind is not a marketplace. A client and a freelancer who have already found each other
formalize an agreement, and its payment is secured by a per-agreement Solana escrow.

## Components and trust boundaries

```
Browser (Next.js, apps/web)                    Solana Devnet
  - MetaMask (Solana, Wallet Standard)  ─tx──►  BountyMind program (programs/bountymind)
  - builds + signs transactions                   Escrow PDA ["escrow", client, agreement_id]
  - recomputes agreement hash locally             Vault = ATA(escrow PDA, test mint)
  - compares on-chain escrow with document              ▲
        │ REST (JWT after wallet sign-in)                │ read-only JSON-RPC
        ▼                                                │
FastAPI (apps/api) ──────────────────────────────────────┘
  - wallet sign-in (Ed25519 nonce)            SQLite (off-chain mirror)
  - agreement versions, canonical hash        - documents, versions, approvals
  - strict transaction verifier               - submissions, rejections, advisories
  - simulated escrow (rules engine)           - verified tx / simulated actions
  - AI (Architect Inference) ──► provider abstraction
  - SSRF-safe evidence fetcher ──► public web / GitHub public API
```

| Component | Trusted for | Never does |
|---|---|---|
| Solana program | Funds and escrow state (source of truth) | Reading or hashing the off-chain document |
| Frontend | Showing data; building and signing user transactions | Holding keys other than through the wallet; trusting the backend's hash without recomputing it |
| Backend | Documents, hashes, access control, verifying transactions | Signing transactions, holding private keys, moving funds |
| AI | Drafting text, flagging ambiguity, advisory evidence review | Setting amounts or deadlines, approving, rejecting, releasing funds |
| Database | Off-chain mirror and audit trail | Overriding chain state (`/sync` always re-reads the chain) |

## On-chain vs off-chain

**On-chain (Escrow account, 665 bytes):**
- client, freelancer, mint, agreement_id (16 bytes), bump, status
- agreement hash, version, total amount
- the 3 time windows, created_at, accepted_at
- per milestone (max 5): amount, deadline, status, criteria_count, submitted_at, submission hash,
  rejection count, rejected criterion index, rejection reason hash

**Off-chain:**
- full agreement text (every version is immutable)
- approvals (each a wallet signature over agreement id, version and hash)
- submission links and notes, rejection explanations
- AI drafts, issues and advisory reports

Only hashes of the off-chain content go on-chain.

## Agreement hashing

- Canonical JSON follows RFC 8785 for the cases our documents use: keys sorted by UTF-16 code
  units, no insignificant whitespace, `JSON.stringify` string escaping, integers only, UTF-8.
- Then SHA-256.
- The implementations are `apps/api/app/canonical.py` and `apps/web/src/lib/canonical.ts`,
  proven identical by `packages/shared/hash-vectors.json`, which covers Unicode/Arabic text,
  escapes, key order, empty fields, unsafe integers, floats and lone surrogates.
- The frontend parses API JSON with `parseStrictJson`, which rejects non-integer number tokens
  exactly like Python.
- The hashed document contains: schema_version, agreement_id, version, network, title,
  summary, both wallets, mint, decimals, total_amount, timing_mode and all 3 windows, scope,
  exclusions, and per milestone the index, title, description, amount (integer string),
  deadline (unix s), deliverables and acceptance criteria.
- Submissions and rejections are hashed the same way (`content_hash`, `reason_hash`).

## Escrow lifecycle

| Instruction | Signer | Transition |
|---|---|---|
| create_and_fund | client | → AwaitingAcceptance; full deposit into the vault |
| accept_agreement(hash, version) | freelancer | → Active |
| cancel_before_accept | client | AwaitingAcceptance → Cancelled; full refund |
| submit_milestone(i, hash) | freelancer | Pending → Submitted (late submission allowed) |
| approve_milestone(i) | client | Submitted → Paid |
| reject_milestone(i, criterion, hash) | client | Submitted → Pending (1st, deadline ≥ now + revision) or Disputed (2nd); allowed while `now ≤ submitted_at + review` |
| claim_after_timeout(i) | freelancer | Submitted → Paid when `now > submitted_at + review` |
| reclaim_expired(i) | client | Pending → Refunded when `now > deadline + grace` |

- When every milestone is Paid or Refunded, the escrow becomes Completed.
- A Disputed milestone stays frozen (MVP).

## Execution modes

- **devnet:** every state change is a real wallet-signed transaction. The backend accepts it
  only after `app/solana/verify.py` has checked it, then mirrors the escrow account.
- **simulated:** labelled `DEMO MODE — NO REAL SOLANA TRANSACTIONS`.
  - The backend applies `app/escrow_rules.py`, which mirrors the program's rules and error codes.
  - No signatures are created and no funds exist.
  - The mode is fixed when the agreement is created; `/tx` refuses simulated agreements and
    `/simulate` refuses devnet ones.

## Timing

- **Standard:** review 96 h, grace 72 h, revision 72 h.
- **Demo** (`timing_mode: "demo"`, shown as `DEMO MODE — shortened Devnet time windows`): 120 s each.
- The windows are part of the hashed document and are stored on-chain at funding. Nothing can
  change them afterwards.
- The program accepts any window from 60 s to 30 days. The exact preset values are enforced
  by the backend schema and checked by the frontend before acceptance.
