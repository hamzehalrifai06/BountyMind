# Live demo script (60–90 seconds)

**Goal:** show one milestone going from submission, through the advisory AI review and the
client's decision, to payment.

Use a workflow you have already tested. **Do not create and fund a new agreement on stage.**

## Prepare before the event (not on stage)

The presenter does all of this personally. Nothing here is done by an AI assistant.

1. Pick the setup:
   - **Option A (preferred if Devnet is stable):** a Devnet agreement that is already funded
     and **Active**, with at least one milestone **Pending**. Set it up during rehearsal with
     your own two wallets.
   - **Option B (no network risk):** the same agreement in **Simulated** mode or **Local
     Demo**. No transactions are made, and the banner says so. Say this on stage.
2. Open two windows, side by side:
   - **Client** — normal Chrome profile, client wallet.
   - **Freelancer** — second profile or Incognito, freelancer wallet.

   Both should already be signed in, with the agreement page open.
3. Put the evidence link (a public GitHub repository or page) in your clipboard. Draft the
   short note.
4. Check before going on stage:
   - MetaMask is on **Devnet**.
   - The client wallet has a little Devnet SOL for the fee.
   - The agreement page shows **"✓ Verified on-chain"**.
5. Open the Solana Explorer tab for the escrow address. Its link is under *Technical details* on
   the agreement page.

## On stage (~75 seconds)

| Time | Window | Do | Say |
|---|---|---|---|
| 0:00 | Freelancer | Show the agreement page: the green **Verified on-chain** panel and the milestones. | "This is a real agreement. The page checks it against the escrow on Solana: verified." |
| 0:10 | Freelancer | On the pending milestone: **Submit work** → paste the link and the note → submit. (Devnet: approve in MetaMask.) | "The freelancer submits the work: a link and a short note." |
| 0:25 | Freelancer or Client | Click **Generate advisory evidence report**. Wait for the per-criterion verdicts. | "Now the AI compares the evidence with each acceptance criterion. This is advice only." |
| 0:45 | Client | Read one verdict aloud. Click **Approve** → confirm. (Devnet: approve in MetaMask.) | "The client decides — not the AI. I approve." |
| 1:00 | Client | Show the milestone marked **Paid**. Open the transaction link in Solana Explorer. | "The smart contract released the payment. Here is the transaction on Solana Devnet." |
| 1:15 | — | Back to the slides (slide 7). | "So that is BountyMind working end to end." |

**Safety rules on stage**
- Only the presenter's own wallets sign, and only the transactions planned above.
- Never show a seed phrase, a private key or a `.env` file. Close those windows beforehand.
- If MetaMask, the RPC or the AI takes more than about **10 seconds**, say *"Let me show you the
  recorded version"* and switch to the backup plan. Don't debug on stage.
- If the page shows **Mismatch** or **Unverified**, don't continue the live flow. Switch to the
  backup.
