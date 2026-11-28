# Known limitations and verification status

## Verification status

| Area | Implemented | Tested locally | Verified on Devnet |
|---|---|---|---|
| Canonical JSON + SHA-256 (Python and TypeScript) | ✅ | ✅ cross-language vectors | n/a |
| Agreement schema and business rules | ✅ | ✅ | n/a |
| Program binary layout (instructions, Escrow account, PDA/ATA derivation) | ✅ | ✅ Python ↔ TypeScript ↔ web3.js | ✅ used by the owner-reported Devnet workflow |
| Anchor program (`programs/bountymind`) | ✅ | built in Solana Playground | ✅ deployed: `12peaNzvgTjhFAU3uTqR7RQBXiGhS8bhLh3zbxjcLCac` (reported by the project owner) |
| Playground test suite (13 tests) | ✅ | n/a | ✅ 13/13 passed on Devnet (reported by the project owner) |
| Wallet sign-in, approvals | ✅ | ✅ | n/a |
| Transaction verifier | ✅ | ✅ against a fake chain with real instruction encoding | ✅ manual two-wallet, three-milestone workflow (reported by the project owner) |
| Simulated escrow mode | ✅ | ✅ full end-to-end | n/a |
| AI drafting, check, advisory | ✅ | ✅ with a fake provider | ❌ no real Architect call yet (no key configured) |
| Evidence fetching / SSRF | ✅ | ✅ with fake DNS and transport | ❌ no live fetch |
| Funding integrity / recovery (escrow-exists guard, version binding, `/sync` recovery, in-browser on-chain comparison) | ✅ | ✅ fake chain (backend) + pure-logic tests (frontend) | ❌ not yet exercised on Devnet |
| Frontend | see `docs/frontend.md` | type check, lint, build | ✅ manual Devnet workflow (reported by the project owner) |

## Product limitations (by decision)
- Amendments after funding, deadline extensions, post-acceptance cancellation and dispute
  settlement are **not implemented**. A Disputed milestone stays frozen.
- No file uploads; evidence is public links and notes only.
- No private GitHub repositories.
- The AI is advisory only.
- MetaMask Solana Devnet works in the **desktop extension only**; there is no mobile support.
- Only the team-created Devnet test token **BMT** (`H7b6EsPkvpuq6AUgvBv8n6R5VX54UrDmXqeaFqeky7MC`, 6 decimals) is
  accepted. It has no value and is **not real USDC**. The UI labels amounts as BMT.

## Technical limitations
- `reclaim_expired` applies to any **Pending** milestone. That includes one that was rejected
  once and not resubmitted within its extended deadline. **This interpretation still needs the
  team's confirmation.**
- The program enforces windows of 60 s to 30 days. The exact presets (demo 120 s / standard
  96 h, 72 h, 72 h) are enforced off-chain by the backend schema and checked in the UI.
- The backend verifier additionally requires payouts to go to the parties' associated token
  accounts. Other accounts owned by the party are valid on-chain but are not mirrored
  automatically (`/sync` still reflects the chain).
- SQLite is single-node; there is no background indexer. The mirror updates through `/tx` and `/sync`.
- There is no rate limiting on AI or evidence endpoints.
- The Architect model id is not assumed; `ARCHITECT_MODEL` must be set. The Architect
  integration has only been tested against a mocked router, not with a live call.
- Locally, BountyMind allows one provider request per user operation and never retries. That
  the charge stays within `exchange.cap_usd` depends on Architect enforcing the cap; this is
  documented by Architect but not verified against a real invoice. When the reported charge is
  missing or not settled, it is recorded as the full cap.
- Because there is no automatic retry, a single invalid AI reply fails the operation
  (`ai_invalid_output`); the user can try again deliberately.
- If the chosen model or offer does not support `json_schema`, set
  `ARCHITECT_STRUCTURED_OUTPUT=json_object`. Pydantic validation still applies either way.
- The AI does not reveal facts versus assumptions as separate fields. That is done through prompt
  rules ("Verified:" / "Assumption:" in advisory reasoning; questions and issues in drafts), so
  that the existing response schemas stay unchanged.
