# BountyMind frontend (apps/web)

Next.js 16 (App Router, Cache Components) + Tailwind + Solana Wallet Adapter + MetaMask Connect Solana.

## Run
```
cd apps/web
cp .env.example .env.local   # fill NEXT_PUBLIC_* (public values only)
npm run dev                  # http://localhost:3000
```

## Pages
| Route | Purpose |
|---|---|
| `/` | Landing: what BountyMind is (not a marketplace), the core principle, devnet/test-token notice |
| `/app` | Connect wallet, sign in (signed login message), list my agreements with role / mode / status badges |
| `/app/new` | Client: brief, freelancer wallet, timing mode (standard / demo), execution mode (simulated / devnet), 1–5 milestones (amount + deadline entered by the human) → AI draft → edit → re-run ambiguity check → local hash preview → create v1 |
| `/app/agreements/[id]` | Versions + approvals (hash re-computed in the browser; mismatch blocks approval/funding/acceptance), propose new version, fund, freelancer pre-acceptance checklist (mirror + fresh on-chain read), milestones with countdowns, submit / approve / reject (criterion + explanation) / claim after timeout / reclaim, AI advisory reports, disputed (frozen) state, transaction history |

## Key modules
- `src/components/Providers.tsx` — awaits `createSolanaClient()` (MetaMask Connect Solana, analytics disabled) **before** mounting `WalletProvider` (`wallets={[]}`, Wallet Standard discovery). Devnet works only with the desktop MetaMask extension.
- `src/lib/auth.tsx` — nonce → `signMessage` → verify → bearer token (memory + sessionStorage, keyed to the wallet).
- `src/lib/api.ts` — typed client for every endpoint in `docs/api.md`; parses responses with `parseStrictJson`.
- `src/lib/chain.ts` — builds instructions with `program.ts`, adds idempotent ATA creation for payout destinations, signs/sends via the wallet adapter, waits for `confirmed`, then `POST /agreements/{id}/tx`. UI state changes only after the backend returns the verified agreement.
- `src/components/agreement/useEscrowAction.ts` — routes actions to `/simulate` (simulated agreements; no signatures) or the devnet flow.
- `src/components/agreement/acceptChecks.ts` — compares parties, mint, agreement id, milestone count, amounts, deadlines, criteria counts, windows, version and hash before acceptance.

## Visual conventions
Panels are colour-coded and labelled: slate = off-chain agreement, violet = AI recommendation (advisory only),
emerald = on-chain escrow (Solana Devnet), amber = simulated escrow, sky = transaction results.
Simulated agreements show a sticky `DEMO MODE — NO REAL SOLANA TRANSACTIONS` banner and never show
signatures or explorer links. `timing_mode: demo` shows `DEMO MODE — shortened Devnet time windows`.
Untrusted text (AI output, notes, evidence) is rendered as plain text; only `https:` links are clickable
(`rel="noopener noreferrer nofollow"`).

## Notes
- The `/app` segment sets `export const instant = false` because it intentionally renders nothing until
  MetaMask Connect has initialized.
- `tsconfig.json` target is ES2020 (BigInt literals in `program.ts`).
- Eligibility of claim / reclaim / reject buttons uses the browser clock; the program (or simulator) enforces the real rule.
