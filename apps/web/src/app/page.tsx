import Link from "next/link";
import { LogoMark, Wordmark } from "@/components/brand/Logo";

const steps = [
  ["Describe", "The client writes a brief and enters the milestone amounts and deadlines. Those numbers always come from people, never from the AI."],
  ["Clarify", "AI turns the brief into a structured agreement — scope, deliverables, acceptance criteria, exclusions — and flags vague terms with questions."],
  ["Agree", "Both parties approve the exact same version. Its fingerprint (SHA-256 hash) is bound to the escrow."],
  ["Escrow", "The client deposits the full amount into an escrow on Solana that only this agreement's rules can release. Nobody — including BountyMind — can move it otherwise."],
  ["Deliver", "The freelancer submits public links. An advisory report helps both sides. The client approves, or rejects citing a specific unmet criterion."],
  ["Get paid", "Approval releases the milestone. If the client stays silent past the review window, the freelancer can claim. Missed deadlines let the client reclaim."],
];

const btn = "inline-flex items-center justify-center rounded-lg px-5 py-2.5 text-sm font-semibold transition";

export default function Landing() {
  return (
    <div className="flex flex-1 flex-col">
      <header className="mx-auto flex w-full max-w-5xl items-center justify-between px-6 py-5">
        <Wordmark size={30} />
        <Link href="/app" className={`${btn} border border-slate-300 bg-white text-slate-800 hover:bg-slate-50`}>
          Open the app
        </Link>
      </header>

      <main className="mx-auto w-full max-w-5xl flex-1 px-6 pb-20 pt-10">
        <section className="grid items-center gap-10 md:grid-cols-[1.4fr_1fr]">
          <div>
            <p className="mb-4 inline-flex items-center gap-2 rounded-full bg-white px-3 py-1 text-xs font-semibold text-slate-700 ring-1 ring-slate-200">
              <span className="h-1.5 w-1.5 rounded-full bg-amber-500" aria-hidden />
              Solana Devnet MVP · Dev3Pack × Superteam Türkiye
            </p>
            <h1 className="text-4xl font-semibold tracking-tight text-slate-900 sm:text-5xl">
              The agreement <span className="text-emerald-600">is</span> the escrow.
            </h1>
            <p className="mt-5 max-w-2xl text-lg text-slate-600">
              BountyMind helps a client and a freelancer who have <strong className="text-slate-800">already found each other</strong>{" "}
              turn a vague brief into clear, milestone-based terms — and secures payment for each milestone in escrow. It is
              not a marketplace.
            </p>
            <div className="mt-8 flex flex-wrap gap-3">
              <Link href="/app/new" className={`${btn} bg-emerald-600 text-white shadow-sm hover:bg-emerald-700`}>
                Draft an agreement
              </Link>
              <Link href="/app" className={`${btn} bg-slate-900 text-white shadow-sm hover:bg-slate-800`}>
                My agreements
              </Link>
            </div>
          </div>
          <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-[0_8px_30px_-12px_rgba(19,32,58,0.18)]">
            <LogoMark size={40} />
            <ul className="mt-5 space-y-4 text-sm">
              {[
                ["AI clarifies the agreement.", "violet"],
                ["The smart contract enforces payment rules.", "emerald"],
                ["Humans make decisions.", "amber"],
              ].map(([t, c]) => (
                <li key={t} className="flex items-center gap-3 font-medium text-slate-800">
                  <span
                    aria-hidden
                    className={`h-2.5 w-2.5 rounded-full ${c === "violet" ? "bg-violet-500" : c === "emerald" ? "bg-emerald-500" : "bg-amber-500"}`}
                  />
                  {t}
                </li>
              ))}
            </ul>
          </div>
        </section>

        <section className="mt-20">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-500">How it works</h2>
          <ol className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {steps.map(([title, text], i) => (
              <li key={title} className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                <div className="flex h-7 w-7 items-center justify-center rounded-full bg-slate-900 text-xs font-semibold text-white">
                  {i + 1}
                </div>
                <h3 className="mt-3 text-base font-semibold text-slate-900">{title}</h3>
                <p className="mt-1.5 text-sm text-slate-600">{text}</p>
              </li>
            ))}
          </ol>
        </section>

        <section className="mt-12 grid gap-4 text-sm text-slate-700 sm:grid-cols-2">
          <div className="rounded-2xl border border-violet-200 bg-violet-50/60 p-5">
            <h3 className="font-semibold text-violet-900">What the AI never does</h3>
            <p className="mt-2">
              It never invents amounts or deadlines, never approves or rejects work, never signs transactions and never
              moves funds. Its reports are advisory.
            </p>
          </div>
          <div className="rounded-2xl border border-amber-200 bg-amber-50/70 p-5">
            <h3 className="font-semibold text-amber-900">Devnet only</h3>
            <p className="mt-2">
              Payments use a team-created 6-decimal <strong>Devnet test token (BMT) with no real value</strong>. Connect with the
              desktop MetaMask extension (Solana); Devnet is not available in MetaMask mobile.
            </p>
          </div>
        </section>
      </main>

      <footer className="border-t border-slate-200 py-6 text-center text-xs text-slate-500">
        BountyMind · Hackathon MVP on Solana Devnet · Not financial software for real funds
      </footer>
    </div>
  );
}
