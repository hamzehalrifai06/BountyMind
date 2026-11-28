# BountyMind

**AI-assisted freelance agreements with milestone escrow on Solana (Devnet MVP).**

> AI clarifies the agreement. The smart contract enforces the payment rules. Humans make the decisions.

## What BountyMind is

Freelance work often goes wrong for the same reasons on both sides. The client fears paying for
work that is incomplete or not what they asked for. The freelancer fears doing the work and not
being paid. Vague requirements make both risks worse, because nobody can say what "done" means.

BountyMind is **not a freelancer marketplace**. It does not find, rank or match people. It is for
a client and a freelancer who **have already found each other** and want to formalize the deal:

1. **Draft.** The client writes a brief and lists milestone titles, amounts and deadlines. AI turns
   this into a structured agreement: scope, exclusions, deliverables and objective acceptance
   criteria per milestone. **The users set the amounts and deadlines; the AI never changes them.**
2. **Clarify.** The AI flags ambiguous terms and asks clarifying questions. Either party can propose
   a new version; every version is stored unchanged and identified by a SHA-256 fingerprint.
3. **Approve.** Both parties sign an approval of the *same* version and hash with their wallets.
4. **Fund.** The client deposits the full amount into a per-agreement escrow (a Solana PDA and its
   token vault). The escrow records the agreement hash and version on-chain.
5. **Accept.** The freelancer checks the escrow against the agreement (recomputed in the browser and
   read directly from the chain) and accepts it on-chain.
6. **Deliver.** For each milestone the freelancer submits evidence (public links and notes).
7. **Review.** An AI evidence report gives a per-criterion advisory opinion. It is clearly labelled
   advisory.
8. **Decide.** The **client** approves (payment is released to the freelancer) or rejects, citing a
   specific acceptance criterion.
9. **Rules the contract enforces:**
   - A first rejection sends the milestone back for revision and guarantees a revision period
     (the deadline can be extended, never shortened).
   - A second rejection marks the milestone **Disputed**: its funds stay **frozen** in the escrow.
     Dispute settlement is not implemented.
   - If the client does not review a submission within the review window, the freelancer can
     claim the payment.
   - If nothing is submitted by the deadline plus a grace period, the client can reclaim that
     milestone's amount.
   - Before the freelancer accepts, the client can cancel for a full refund.

## What the AI does and does not do

| The AI does | The AI does not |
|---|---|
| Structure a brief into scope, deliverables and acceptance criteria | Set or change amounts, deadlines, parties or the token |
| Flag ambiguous or untestable wording and ask clarifying questions | Approve or reject a milestone |
| Give an advisory, per-criterion review of submitted evidence | Sign anything, hold keys, or release or freeze funds |

Every AI output is validated by the backend. A draft that alters the user's amounts, deadlines or
milestones is refused. An advisory may only cite evidence URLs that were actually fetched, and it
must cover exactly the milestone's criteria. Only the client's wallet can sign `approve_milestone`.

## Technical architecture

| Layer | Stack | Role |
|---|---|---|
| Frontend (`apps/web/`) | Next.js 16, React 19, TypeScript, Tailwind CSS 4, `@solana/web3.js`, Solana wallet adapter (MetaMask Solana) | Agreement workflow, wallet signing, in-browser hash checks, direct on-chain reads |
| Backend (`apps/api/`) | FastAPI, Python, Pydantic, SQLAlchemy, SQLite | Wallet sign-in, agreement versions and approvals, AI calls, evidence fetching, transaction verification, simulator |
| Program (`programs/bountymind/`) | Rust, Anchor 0.29, SPL Token | Escrow PDA per agreement, milestone state machine, payment rules |
| Shared (`packages/shared/`) | JSON schema + test vectors | Same canonical JSON and SHA-256 in Python and TypeScript; same binary layout in both |

**On-chain vs. off-chain.** The agreement *text* lives off-chain in the database, as immutable
versions. The chain stores what money depends on: the parties, the mint, the amounts, deadlines,
criteria counts, time windows, milestone statuses, and the agreement's hash and version. The
backend database is a **mirror**. It is only updated from transactions the backend has fetched and
verified itself (`/tx`) or from a fresh read of the escrow account (`/sync`). Where they disagree,
the chain wins.

**Integrity safeguards** (see `docs/threat-model.md`):

- Once an escrow exists on-chain, the backend refuses new versions and new approvals. It checks
  the chain directly, and if the chain cannot be read it refuses (fails closed).
- Funding is bound to the stored version whose hash *and* version the on-chain escrow commits to,
  and only if both parties' signed approvals of exactly that version still verify.
- If the escrow was funded but the backend never recorded it (for example, a lost request),
  `/sync` recovers it. The recovery is recorded as a `recovered_funding` event, never as an
  invented transaction signature.
- After funding, the agreement page recomputes the hash in the browser and compares it, field by
  field, with the escrow read directly from Solana. It shows one of three states:
  - **Verified**
  - **Mismatch:** escrow actions are blocked.
  - **Unverified:** the chain could not be read.

  It also checks that the connected wallet is the party who must sign.

## Solana Devnet

| | |
|---|---|
| Network | Solana **Devnet** only |
| Program ID | `12peaNzvgTjhFAU3uTqR7RQBXiGhS8bhLh3zbxjcLCac` |
| Allowed token mint | `H7b6EsPkvpuq6AUgvBv8n6R5VX54UrDmXqeaFqeky7MC` (**BMT**, 6 decimals) |
| Token | **BMT is a team-created Devnet test token.** It has no value. It is not a production token, not a launched cryptocurrency and not USDC. |

The program accepts only this mint, and checks both its address and its 6 decimals. The backend
and the frontend refuse any other mint as well.

**Deployment and test status, as reported by the project owner:**

- The program is deployed to Devnet at the ID above.
- The 13 tests in the Anchor test suite (`programs/bountymind/tests/bountymind.test.ts`) passed on
  Devnet in Solana Playground.
- A manual end-to-end workflow was completed on Devnet: two wallets, one agreement, three
  milestones.

These Devnet runs are not repeated automatically.

The user interface labels all amounts as **BMT** ("BountyMind Devnet test token — no real value").

## Setup

Requirements:

- Node.js 20+ (developed on 26).
- Python 3.12+ (developed on 3.14).
- For Devnet use: the MetaMask browser extension on desktop Chrome, with Solana enabled and set to
  Devnet. Mobile is not supported.
- To rebuild or redeploy the program: a browser with Solana Playground.

```bash
# Backend
cd apps/api
python -m venv .venv
.venv/Scripts/python -m pip install -r requirements.txt     # Windows (use .venv/bin/python elsewhere)
cp ../../.env.example .env        # then edit: JWT_SECRET, AI settings, program id, mint
.venv/Scripts/python -m uvicorn app.main:app --port 8000

# Frontend
cd apps/web
npm install
cp .env.example .env.local        # NEXT_PUBLIC_API_URL, RPC, program id, mint
npm run dev                       # http://localhost:3000
```

Use `http://localhost:3000`, not `127.0.0.1`, which the default CORS settings don't allow. Never
commit `.env` files, keypairs or seed phrases. **The backend never needs a private key.**

### Environment variables

See `.env.example` (root, backend) and `apps/web/.env.example` (frontend). Key settings:

- `JWT_SECRET`: at least 32 random characters.
- `AUTH_DOMAIN`: the frontend host shown in the sign-in message.
- `SOLANA_RPC_URL` / `NEXT_PUBLIC_SOLANA_RPC_URL`: a Devnet RPC endpoint.
- `BOUNTYMIND_PROGRAM_ID` / `BOUNTYMIND_TOKEN_MINT` (backend) and `NEXT_PUBLIC_PROGRAM_ID` /
  `NEXT_PUBLIC_TOKEN_MINT` (frontend): the program ID and BMT mint above, required for Devnet mode.
  - Unset, malformed or placeholder values are reported by name in `/health` → `config_problems`,
    and every on-chain route then returns 503.
  - AI drafting and simulated mode don't need them.
- `ARCHITECT_API_KEY`, `ARCHITECT_MODEL` (and optionally `ARCHITECT_BASE_URL`): required for real
  AI drafting, checks and advisory.
  - The model ID is not assumed.
  - The key stays in the backend: it is never sent to the browser, logged or returned.
  - The older `AI_*` names still work.
- `ARCHITECT_CAP_USD` (default `0.02`, maximum `0.10`): the spending limit for **one user
  operation**. BountyMind makes at most one provider request per operation and never retries
  automatically.
- `LOCAL_DEMO`, `AI_PROVIDER=offline-demo`, `LOCAL_DEMO_ALLOW_REAL_AI`: see *Local demo* below.
- `GITHUB_TOKEN` (optional): a token with no repository permissions. It only raises the public
  API rate limit for evidence fetching.

## Modes

- **Devnet:** real wallet-signed transactions on Solana Devnet with the BMT test token. The backend
  verifies each one before it is mirrored.
- **Simulated** (`DEMO MODE — NO REAL SOLANA TRANSACTIONS`): the backend applies the program's
  rules in `app/escrow_rules.py`. No transactions, no signatures, no tokens. Use it to run the
  full workflow without Devnet SOL.
- **Demo timing** (`DEMO MODE — shortened Devnet time windows`): 120 s review, grace and revision
  windows instead of 96 h / 72 h / 72 h. The timing is part of the hashed agreement.

## Local demo (no wallet, no AI key, no Devnet)

These must be switched on explicitly. Both are **off by default** and refused when
`APP_ENV=production`.

- `LOCAL_DEMO=true` enables "Continue as Demo Client / Demo Freelancer".
  - These are fixed placeholder identities with no keys.
  - They can only create and use **simulated** agreements with each other.
  - The backend refuses `/tx` and `/sync` for them, and refuses Devnet agreements.
  - Their approvals are stored as `LOCAL-DEMO-UNSIGNED`.
- `AI_PROVIDER=offline-demo` (only together with `LOCAL_DEMO`) is a deterministic template
  drafter labelled **"offline-demo-template (NOT AI)"**. All its advisory verdicts are
  `unable_to_verify`.

```powershell
# Terminal 1 — backend
cd apps\api
$env:LOCAL_DEMO = "true"; $env:AI_PROVIDER = "offline-demo"; $env:DATABASE_URL = "sqlite:///./bountymind-demo.db"
$env:JWT_SECRET = (.\.venv\Scripts\python.exe -c "import secrets; print(secrets.token_urlsafe(48))")
.\.venv\Scripts\python.exe -m uvicorn app.main:app --port 8000
# Terminal 2 — frontend
cd apps\web; npm run dev
```

**Testing both roles:** use a normal Chrome window for **Demo Client** and an Incognito window for
**Demo Freelancer**. Each window keeps its own session, and both see the same agreements. To
switch roles, use **Sign out**.

## Tests

```bash
# Backend: 273 tests. Schema, hashing, auth, simulated end-to-end, Devnet verifier, funding
# integrity and recovery, AI guards, Architect provider (mocked, no network, no credits), SSRF.
# Every test uses a fake chain reader and a fake AI provider.
cd apps/api && .venv/Scripts/python -m pytest -q

# Cross-language TypeScript checks: 60 tests. Hash vectors, program layout, PDA derivation,
# IDL compatibility, on-chain integrity / recovery logic.
node --test tests/

# Frontend static checks
cd apps/web && npx tsc --noEmit && npx eslint . && npx next build

# Regenerate shared vectors (only after an intentional change)
apps/api/.venv/Scripts/python packages/shared/generate_hash_vectors.py
apps/api/.venv/Scripts/python packages/shared/generate_program_vectors.py
```

The Anchor program tests run in Solana Playground against Devnet; see
`programs/bountymind/README.md`.

## Redeploying the program (needs Devnet SOL)

Only needed for a fresh deployment. The current deployment is listed above.

1. In Solana Playground: `solana airdrop 2`, then `spl-token create-token --decimals 6`.
2. Put the mint into `ALLOWED_MINT` (`src/lib.rs`) and `MINT` (`tests/bountymind.test.ts`).
3. Paste both files into Playground → `build` → copy `declare_id!` back → `deploy` → `test`.
4. Set the program ID and mint in the backend and frontend environment files.
5. Mint test tokens into the client wallet's associated token account for the mint.

Details: `programs/bountymind/README.md`.

## Implemented, limited, and not implemented

**Implemented (MVP, Devnet):**

- Wallet sign-in.
- AI drafting and ambiguity checks.
- Immutable, hashed versions with two-party signed approvals.
- Escrow funding, acceptance and cancellation before acceptance.
- Evidence submission and AI advisory review.
- Client approve and reject.
- Dispute freeze after a second rejection.
- Timeout claim and reclaim.
- Funding recovery and on-chain integrity checks.
- Simulated mode and Local Demo.

**Known limitations:**

- **Devnet only, test token only. This is not production software** and has had no security audit.
  No real money and no real customers.
- Disputed milestones stay frozen. There is no arbitration or dispute settlement.
- No amendments after funding, no post-acceptance cancellation, and no manual deadline
  extensions (only the automatic one after a first rejection).
- Evidence is public links and notes only: no file uploads and no private repositories.
- SQLite, single node, no background indexer. The mirror updates through `/tx` and `/sync`.
- No rate limiting on the AI and evidence endpoints.
- Desktop MetaMask (Solana, Devnet) only.

Full list: [`docs/known-limitations.md`](docs/known-limitations.md).

**Not implemented (ideas only):**

- Dispute resolution.
- Mainnet or real stablecoins.
- File-based evidence.
- Notifications.

## Repository layout

| Path | What |
|---|---|
| `programs/bountymind/` | Anchor 0.29 program (`src/lib.rs`), Playground test suite, deploy guide |
| `apps/api/` | FastAPI backend: auth, agreements, AI, evidence, transaction verifier, simulator |
| `apps/web/` | Next.js 16 frontend: wallet (MetaMask Solana), agreement workflow |
| `packages/shared/` | Agreement JSON schema, hash and program-layout test vectors (+ generators) |
| `tests/` | Cross-language and frontend-logic tests (`node --test`) |
| `docs/` | `architecture.md`, `api.md`, `threat-model.md`, `demo-script.md`, `known-limitations.md`, `frontend.md`, `presentation/` |
