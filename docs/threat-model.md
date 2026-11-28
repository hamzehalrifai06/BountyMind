# Threat model (MVP, Devnet only)

## Assets
- Escrowed test tokens.
- Agreement integrity: both parties sign the same terms.
- Wallet identity.
- The AI provider key.
- The backend host's network position (SSRF).

## Threats and mitigations

| Threat | Mitigation | Where | Tested |
|---|---|---|---|
| Wrong party moves funds | `has_one` and signer checks on every instruction; payout accounts must belong to the right party | program | Playground suite (not yet run) |
| Double payment / double refund | State checks before any transfer; Paid and Refunded are terminal | program + simulator | simulator ✅, program pending |
| Fake vault or mint | Vault must be the escrow PDA's ATA; `ALLOWED_MINT` hardcoded; classic Token program | program + verifier | verifier ✅, program pending |
| Escrow changed after acceptance | No instruction changes windows, amounts, parties or hash | program | by inspection |
| Arithmetic overflow | `checked_add` everywhere; deadline horizon ≤ 5 years | program | pending |
| Client rejects forever | Maximum 2 rejections → Disputed (frozen) | program | simulator ✅ |
| Rejection right before the deadline | Deadline extended to at least now + revision period | program | simulator ✅ |
| Client silent after a submission | `claim_after_timeout` after the review window | program | simulator ✅ |
| Rejection citing a criterion that doesn't exist | criterion_index < criteria_count, stored on-chain | program (fixed in this audit) | simulator ✅ |
| Backend shows document A, user signs hash B | Frontend recomputes the canonical hash locally; approvals are wallet signatures over id, version and hash | web + api | api ✅ |
| Freelancer accepts different terms | `accept_agreement` requires the expected hash and version; the UI compares every on-chain field first | program + web | simulator ✅ |
| Forged or failed "transaction succeeded" claims | Backend fetches the confirmed tx itself and checks program, instruction, signer, PDA, mint, vault, args and resulting state; signatures are unique | api | ✅ 17 tests |
| Database tampering overriding the chain | `/sync` re-reads the chain; the mirror is replaced | api | ✅ |
| Replayed login | One-time nonce, 5-minute TTL, domain-bound message, consumed on any attempt | api | ✅ |
| IDOR | Missing and foreign agreements both return 404; role checks on every write | api | ✅ |
| AI alters money or dates | AI never sets them; echoed values must match, else retried once then rejected | api | ✅ |
| AI fabricates verdicts | Verdicts limited to an enum; must cover exact criteria; URLs must have been fetched; no evidence → `unable_to_verify` | api | ✅ |
| Prompt injection in brief or evidence | Inputs wrapped as untrusted data; outputs schema-validated; AI has no authority | api | partial (design) |
| SSRF via evidence links | https/443 only; DNS checked against non-global ranges (incl. metadata, CGNAT, mapped IPv6); connection pinned to the checked IP; redirects re-validated (max 3); size, time and content-type limits | api | ✅ 29 tests |
| XSS from evidence or AI text | Rendered as plain text; HTML stripped server-side; links only https with `rel=noopener noreferrer nofollow` | web + api | by inspection |
| Secret leakage | `.env` ignored; keys only in env; `/health` reports names only; provider errors don't echo bodies | all | ✅ repository audit |

## Known gaps (accepted for the MVP)
- **Vault pre-creation:** anyone who learns an agreement_id before funding can create the
  vault ATA first, so `init` fails. This is a denial of service only; no funds are at risk.
  IDs are random UUIDs.
- **No rate limiting** on AI or evidence endpoints. A key spend limit should be set at the provider.
- **Disputes stay frozen.** There is no arbitration or mutual settlement in the MVP.
- **No audit.** Devnet only; never deploy to mainnet as is.
