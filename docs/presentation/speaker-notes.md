# BountyMind — Speaker notes (Demo Day)

**Target:** about 5 minutes in total, including a live demo of about 75 seconds.
This is a working target, not a confirmed event limit. The same notes are inside the `.pptx`
(Presenter View).

**Tips**
- Speak slowly. Short sentences are fine.
- You don't need to memorize anything. Glance at the bold first line of each slide and talk
  naturally.
- If you lose your place, look at the slide title and say it in your own words.
- Pause for one second after each slide changes.

| # | Slide | Time | Running total |
|---|---|---|---|
| 1 | BountyMind | 0:20 | 0:20 |
| 2 | The problem | 0:30 | 0:50 |
| 3 | Our solution | 0:30 | 1:20 |
| 4 | AI-powered agreements | 0:35 | 1:55 |
| 5 | Solana escrow | 0:30 | 2:25 |
| 6 | How it works | 0:25 | 2:50 |
| — | **Live demo** | 1:15 | 4:05 |
| 7 | What we built | 0:30 | 4:35 |
| 8 | Vision and closing | 0:20 | 4:55 |

---

## 1 — BountyMind (0:20)

**Hi everyone. This is BountyMind.**

BountyMind helps a client and a freelancer agree on work, check the work, and handle the payment
safely. Our idea is simple: clear agreements, verified work, secure payments.

*Transition:* Let me start with the problem.

## 2 — The problem (0:30)

**Freelance work has a trust problem on both sides.**

The client pays and worries: will the work be finished? Will it be what I asked for? The
freelancer works and worries: will I actually get paid?

And very often the requirements are vague. Nobody wrote down what "done" means. So every review
turns into an argument.

*Transition:* So how do we fix this?

## 3 — Our solution (0:30)

**BountyMind is for people who already found each other.** Maybe on social media, maybe through a
friend.

We are not a marketplace. We don't find freelancers, and we don't decide who gets paid.

We do three things:
- We help both sides write a clear agreement.
- We lock the money in escrow before work starts.
- A smart contract enforces the payment rules.

*Transition:* The first step is the agreement itself — and that is where AI helps.

## 4 — AI-powered agreements (0:35)

**The client writes a short brief, the milestone titles, the amounts and the deadlines.**

The AI turns this into a structured agreement: the scope, the deliverables, and clear acceptance
criteria for each milestone. It also finds vague words, like "modern" or "fast", and asks
questions before anyone signs.

One important rule: the client controls the money and the dates. If the AI tries to change an
amount or a deadline, our backend rejects that draft.

*Transition:* When both sides are happy, they both sign the same version with their wallets. Then
the money moves into escrow.

## 5 — Solana escrow (0:30)

**Here is the payment flow.**

1. The client funds the escrow on Solana.
2. The freelancer accepts the agreement.
3. For each milestone, the freelancer submits evidence, like links to the work.
4. The AI checks the evidence against the acceptance criteria and gives advice. Only advice.
5. The client makes the final decision.
6. The smart contract enforces it.

Very important: **the AI never touches the money.** Only the client's wallet can approve a
payment. And if the client simply ignores the work, the freelancer can claim the payment after
the review window.

## 6 — How it works (0:25)

**So the whole journey looks like this: draft, clarify, both sign, fund, accept, submit, review,
paid.**

The first part happens off-chain, with AI. The money part happens on Solana.

The contract also handles the hard cases:
- Rejected twice? The funds freeze.
- Client silent? The freelancer can claim.
- Nothing delivered? The client gets the money back.

*Transition:* Now let me show you the real thing. → **Live demo** (see `live-demo-script.md`).

## 7 — What we built (0:30)

**So what did we actually build?**

- A working web app where two people sign in with their wallets.
- AI drafting with ambiguity detection.
- AI evidence review — as advice only.
- A real smart contract on Solana Devnet. All 13 of our contract tests passed on Devnet, and we
  completed a full workflow with two wallets and three milestones.

To be clear: this is Devnet, with our own test token called BMT. It has no value. It's an MVP,
not a product with customers yet.

## 8 — Vision and closing (0:20)

**Our vision is simple:** a more transparent way to agree on work, check the work, and handle the
payment. Clear terms. Money locked to those terms. Fair rules for both sides.

So trust is no longer a gamble.

**Thank you. We're happy to take your questions.**

## 9–11 — Backup: recorded demo (only if the live demo fails)

These slides show genuine screenshots of the app running in **Local Demo** mode. **Say out loud
that they are simulated:** no wallet, no Solana transactions, no funds move. The draft and the
advisory come from an offline template, **not AI**. Every slide carries a gold "LOCAL DEMO ·
SIMULATED" label.

- **9 — Sign in and draft:** the demo sign-in (placeholder identities, not wallets) and the
  ambiguity panel, labelled "offline-demo-template (NOT AI)".
- **10 — Agree and fund:** both sides approve version 1. The funding dialog says "Simulated — no
  real tokens move and no transaction is created."
- **11 — Deliver, review, pay:** the submitted evidence, the offline advisory (every verdict is
  "Unable to verify"), the client's "Approve and release" decision, and milestone 1 marked
  **Paid**. The payment is simulated.

On Devnet, the same steps are real wallet-signed transactions. That is what the live demo shows.

---

## Likely questions — short answers

| Question | Answer |
|---|---|
| **What if the client never approves?** | After the review window, the freelancer can claim the payment. The client can't block it forever. |
| **What if they really disagree?** | After two rejections, the milestone is disputed and the money is frozen. A dispute-resolution process is future work; it is not built yet. |
| **Can the AI steal or move money?** | No. The AI has no keys and no access to the escrow. Only the client's wallet can approve a payment. |
| **Is this real money?** | No. It runs on Solana Devnet with BMT, our own test token, which has no value. |
| **Why blockchain?** | Neither side has to trust us or each other with the money. The rules are enforced by the contract, and anyone can check the escrow. |
| **Who are your users?** | Clients and freelancers who already found each other and want safe payment. We don't have customers yet; this is an MVP. |
