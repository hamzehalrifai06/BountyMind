# Backup demo plan

Use this when the internet, Devnet RPC, MetaMask or the AI provider fails, or when anything
takes more than about 10 seconds on stage. Switch calmly:

> "Live demos and Wi-Fi don't always agree — here is the recording of the same flow."

## What to prepare during rehearsal

Use only real material from your own rehearsal run. Never use edited or invented screens.

1. **Screen recording (60–90 s)** of the exact live-demo flow (`live-demo-script.md`):
   - Record during a successful rehearsal, with the Verified panel visible.
   - Save it **locally** on the presenting laptop and on a USB stick. Don't rely on streaming it.
2. **Real screenshots** taken in the same run:
   1. Agreement page with **✓ Verified on-chain**.
   2. The milestone after **Submit work**.
   3. The **AI advisory evidence report** with its "advisory only" disclaimer.
   4. The client's **Approve** confirmation.
   5. The milestone marked **Paid**.
   6. The transaction in **Solana Explorer (Devnet)**.

   You can add them as extra slides after slide 6, titled "Demo (recorded)".

   **Already in the deck:** backup slides 9–11, "Recorded demo 1–3". They use genuine
   **Local Demo** screenshots from `screenshots/`, labelled simulated and offline template, NOT AI.
   They have no Explorer step, because Local Demo makes no transactions. Use them as-is, or replace
   them with screenshots from your own Devnet rehearsal.
3. **Explorer links** from the earlier manual Devnet workflow (two wallets, three milestones):
   - Bookmark the program account `12peaNzvgTjhFAU3uTqR7RQBXiGhS8bhLh3zbxjcLCac`.
   - Bookmark one real transaction signature.
   - Open them in tabs before you start. They load even if the app is down, as long as there is
     internet.
4. **Offline fallback.** Start the app in **Local Demo** mode on the laptop (see the README). It
   needs no internet, no wallet and no AI key. It is clearly labelled simulated, and its
   advisory says *"offline-demo-template (NOT AI)"*. **Say this out loud** if you use it.

## Decision tree on stage

| Problem | Do this |
|---|---|
| Wallet or Devnet slow or failing | Play the recording |
| No internet at all | Play the recording or show the screenshots; optionally run Local Demo, labelled as simulated |
| AI advisory slow or failing | Say *"the AI is advisory anyway — the client decides"*, then approve, or switch to the recording |
| Page shows **Mismatch** or **Unverified** | Stop the live flow and play the recording. Optionally say: *"this is the safety check doing its job"* |
| Projector or laptop problem | Present from the PDF (`BountyMind-DemoDay.pdf`) on a second device; describe the demo using slide 5 |

## Don'ts

- Don't create or fund a new agreement on stage.
- Don't type secrets, open `.env` files or show a seed phrase.
- Don't present simulated or Local Demo results as real Devnet transactions.
