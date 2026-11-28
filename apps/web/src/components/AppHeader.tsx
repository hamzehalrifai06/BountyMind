"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { useAuth } from "@/lib/auth";
import { Wordmark } from "./brand/Logo";
import { Badge, Button, shortKey } from "./ui";

const NAV = [
  { href: "/app", label: "Agreements" },
  { href: "/app/new", label: "New agreement" },
];

export default function AppHeader() {
  const { wallet, token, signIn, signOut, signingIn, error, demoRole } = useAuth();
  const pathname = usePathname();
  const isDemo = !!(demoRole && token);
  const roleName = demoRole === "client" ? "Demo Client" : "Demo Freelancer";

  return (
    <header className="border-b border-slate-200 bg-white/90 backdrop-blur">
      {isDemo && (
        <div className="border-b border-amber-300 bg-amber-100 text-amber-950">
          <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-1.5 text-xs sm:px-6">
            <span className="flex items-center gap-2">
              <span className="rounded bg-amber-500 px-1.5 py-0.5 font-bold uppercase tracking-wider text-white">Local demo</span>
              <span>
                Signed in as <strong>{roleName}</strong> — a placeholder identity, <strong>not a real wallet</strong>. Every
                escrow action is simulated; no funds move.
              </span>
            </span>
          </div>
        </div>
      )}
      <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
          <Link href="/" aria-label="BountyMind home">
            <Wordmark size={28} />
          </Link>
          <nav className="flex gap-1 text-sm">
            {NAV.map((n) => {
              const active = n.href === "/app" ? pathname === "/app" || pathname.startsWith("/app/agreements") : pathname.startsWith(n.href);
              return (
                <Link
                  key={n.href}
                  href={n.href}
                  aria-current={active ? "page" : undefined}
                  className={`rounded-lg px-3 py-1.5 font-medium transition ${
                    active ? "bg-slate-100 text-slate-900" : "text-slate-600 hover:bg-slate-50 hover:text-slate-900"
                  }`}
                >
                  {n.label}
                </Link>
              );
            })}
          </nav>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {isDemo ? (
            <>
              <Badge tone="amber">
                <span className="h-1.5 w-1.5 rounded-full bg-amber-500" aria-hidden />
                {roleName}
              </Badge>
              <Button variant="secondary" onClick={signOut}>Sign out</Button>
            </>
          ) : (
            <>
              <Badge tone="blue">Solana Devnet</Badge>
              {wallet && token && (
                <>
                  <Badge tone="green">
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden />
                    {shortKey(wallet)}
                  </Badge>
                  <Button variant="secondary" onClick={signOut}>Sign out</Button>
                </>
              )}
              {wallet && !token && (
                <Button onClick={signIn} disabled={signingIn}>
                  {signingIn ? "Waiting for signature…" : "Sign in with wallet"}
                </Button>
              )}
              {!demoRole && <WalletMultiButton />}
            </>
          )}
        </div>
      </div>
      {error && <div className="bg-rose-50 px-6 py-1.5 text-center text-sm text-rose-800">{error}</div>}
    </header>
  );
}
