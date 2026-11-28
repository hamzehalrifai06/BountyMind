"use client";

import { useEffect, useState, type ReactNode } from "react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { LogoMark } from "./brand/Logo";
import { Button, ErrorBox, Notice, Spinner } from "./ui";

/** Whether the backend has the LOCAL DEMO (no-wallet) sign-in enabled. Off by default. */
function useLocalDemoEnabled(): boolean | null {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  useEffect(() => {
    let cancelled = false;
    api
      .health()
      .then((h) => {
        if (!cancelled) setEnabled(h.local_demo === true);
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return enabled;
}

const DEMO_ROLES = [
  {
    role: "client" as const,
    title: "Continue as Demo Client",
    who: "The person paying for the work",
    points: ["Draft an agreement and set amounts and deadlines", "Fund the (simulated) escrow", "Review milestones: approve, or reject with a reason"],
  },
  {
    role: "freelancer" as const,
    title: "Continue as Demo Freelancer",
    who: "The person doing the work",
    points: ["Review and approve the agreement", "Accept the funded escrow", "Submit evidence and get paid per milestone"],
  },
];

/** Renders children only for a signed-in wallet (or a local demo session). */
export default function SignInGate({
  children,
}: {
  children: (ctx: { wallet: string; token: string }) => ReactNode;
}) {
  const { wallet, token, signIn, signInDemo, signingIn, error } = useAuth();
  const localDemo = useLocalDemoEnabled();
  if (wallet && token) return <>{children({ wallet, token })}</>;

  const walletCard = (
    <section className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
      <h2 className="text-base font-semibold text-slate-900">{wallet ? "Sign in with your wallet" : "Connect a Solana wallet"}</h2>
      <p className="mt-1 text-sm text-slate-600">
        Your wallet is your identity. Signing the login message proves you control it — it does <strong>not</strong>{" "}
        authorize any transaction or transfer.
      </p>
      <div className="mt-3">
        <Notice tone="info">
          Use the <strong>desktop MetaMask extension</strong> with Solana enabled and set to Devnet. MetaMask mobile does
          not support Devnet. In the wallet list, MetaMask may appear under &ldquo;More wallets&rdquo;.
        </Notice>
      </div>
      <div className="mt-4 flex flex-wrap gap-2">
        {!wallet ? (
          <WalletMultiButton />
        ) : (
          <Button onClick={signIn} disabled={signingIn}>
            {signingIn ? "Waiting for signature…" : "Sign in with wallet"}
          </Button>
        )}
      </div>
    </section>
  );

  return (
    <div className="mx-auto max-w-4xl space-y-6 py-4">
      <div className="text-center">
        <LogoMark size={44} className="mx-auto" />
        <h1 className="mt-3 text-2xl font-semibold tracking-tight text-slate-900">Welcome to BountyMind</h1>
        <p className="mt-1 text-sm text-slate-600">Sign in to see your agreements and milestones.</p>
      </div>

      <ErrorBox error={error} />

      {localDemo === null && (
        <div className="flex justify-center text-sm text-slate-500">
          <Spinner className="mr-2 text-emerald-600" /> Checking sign-in options…
        </div>
      )}

      {localDemo && (
        <section className="space-y-4 rounded-2xl border border-amber-300 bg-amber-50/60 p-5 sm:p-6">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded bg-amber-500 px-1.5 py-0.5 text-[11px] font-bold uppercase tracking-wider text-white">
              Local demo
            </span>
            <h2 className="text-base font-semibold text-slate-900">Try it without a wallet</h2>
          </div>
          <p className="text-sm text-amber-950">
            <strong>DEMO MODE — NO REAL SOLANA TRANSACTIONS.</strong> The demo identities are fixed placeholders with no
            keys — <strong>they are not real wallets</strong>. They can only create and use simulated agreements with each
            other, and every deposit or payment is simulated. This option appears only because the backend runs with{" "}
            <code className="rounded bg-amber-100 px-1">LOCAL_DEMO=true</code>.
          </p>
          <div className="grid gap-4 sm:grid-cols-2">
            {DEMO_ROLES.map((r) => (
              <div key={r.role} className="flex flex-col rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
                <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">{r.who}</div>
                <ul className="mt-2 flex-1 space-y-1.5 text-sm text-slate-700">
                  {r.points.map((p) => (
                    <li key={p} className="flex gap-2">
                      <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" aria-hidden />
                      {p}
                    </li>
                  ))}
                </ul>
                <div className="mt-4">
                  <Button
                    variant={r.role === "client" ? "primary" : "accent"}
                    size="lg"
                    onClick={() => signInDemo(r.role)}
                    disabled={signingIn}
                  >
                    {r.title}
                  </Button>
                </div>
              </div>
            ))}
          </div>
          <p className="text-xs text-slate-600">
            To play both sides: use the <strong>Demo Client</strong> in a normal browser window and the{" "}
            <strong>Demo Freelancer</strong> in an Incognito/Private window. Each window keeps its own session; both see
            the same agreements from the shared backend.
          </p>
        </section>
      )}

      {localDemo === false || localDemo === null ? (
        walletCard
      ) : (
        <details className="group rounded-2xl border border-slate-200 bg-white shadow-sm">
          <summary className="cursor-pointer list-none px-6 py-4 text-sm font-medium text-slate-700 hover:text-slate-900">
            Or sign in with a real Solana wallet (Devnet) <span className="text-slate-400 group-open:hidden">▸</span>
          </summary>
          <div className="border-t border-slate-100 [&>section]:rounded-none [&>section]:border-0 [&>section]:shadow-none">{walletCard}</div>
        </details>
      )}
    </div>
  );
}
