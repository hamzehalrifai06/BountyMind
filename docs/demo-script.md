# Demo script

Use two browser profiles in desktop Chrome, each with the MetaMask extension: **Client** and
**Freelancer**. Both must be on Solana Devnet.

## Local demo setup (no wallet, no AI key)
With the backend started with `LOCAL_DEMO=true` (see the README), the sign-in screen shows
**Continue as Demo Client** and **Continue as Demo Freelancer**. These are placeholder
identities, not wallets; everything they do is simulated.
- Open a **normal Chrome window** → Continue as **Demo Client**.
- Open an **Incognito window** (Ctrl+Shift+N) → Continue as **Demo Freelancer**.
- Each window keeps its own session (stored per tab), and both talk to the same backend
  database, so both see the same agreement. Refresh to pick up the other side's changes (the
  agreement page also refreshes itself every 15 s).
- There is no in-app role switch. To change role in a window, use **Sign out** in the header.
- Every money action (fund, accept, approve, reject, claim, reclaim, cancel) asks for
  confirmation first and is labelled as simulated.

## A. Simulated walkthrough (no Devnet SOL needed)
Banner: `DEMO MODE — NO REAL SOLANA TRANSACTIONS`. No funds move; no signatures are created.
1. **Client** connects MetaMask and signs in. Signing proves wallet ownership; it is not a transaction.
2. New agreement:
   - Paste a brief and the freelancer's wallet.
   - Enter 3 milestones with amounts and deadlines.
   - Choose timing **demo** and execution mode **simulated**.
3. **AI draft:**
   - Show that amounts and deadlines are exactly what was typed.
   - Show the ambiguity issues and clarifying questions.
   - Edit a criterion; re-run the check.
4. Save the agreement and show the version hash. Show that the browser recomputed the same hash.
5. Both parties approve: each wallet signs "agreement id + version + hash".
6. **Client** funds (simulated). The escrow shows AwaitingAcceptance.
7. **Freelancer** opens the agreement. The checklist compares the escrow with the document,
   then the freelancer accepts.
8. **Freelancer** submits milestone 0 with a public GitHub repository link and notes.
9. Generate the **AI advisory**: likely_met / not_met / unable_to_verify, with evidence URLs.
   Stress that it is advisory only.
10. **Client** approves milestone 0. It becomes Paid.
11. Milestone 1: submit → client rejects, citing a criterion and an explanation (Pending,
    deadline extended) → resubmit → reject again → **Disputed (frozen)**.
12. Milestone 2: submit, wait 2 minutes → **freelancer claims after the timeout**.
13. Second agreement: fund it, then **cancel before acceptance** for a full refund.

## B. Real Devnet run (after the program is deployed)
1. Same flow with execution mode **devnet**. Each action opens MetaMask for a real transaction.
2. After each action, show the Solana Explorer link and that the backend mirrored the
   **verified** state.
3. To show `reclaim_expired`, leave one milestone unsubmitted for its deadline plus 2 minutes.

## Talking points
- "The agreement is the escrow": the on-chain hash and terms bind payments to the exact signed document.
- The AI never touches money or dates and cannot approve anything.
- The backend cannot fake a payment: it only mirrors transactions it verified on-chain.
- The token is a Devnet test token, not real USDC.
