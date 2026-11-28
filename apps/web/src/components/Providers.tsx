"use client";

/**
 * Wallet + auth providers for the /app section.
 *
 * MetaMask Connect Solana registers MetaMask through the Wallet Standard. Per the official
 * guide, createSolanaClient() must finish BEFORE WalletProvider mounts, otherwise MetaMask
 * does not appear in the wallet list — hence the ready gate. Devnet works only with the
 * desktop MetaMask browser extension.
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ConnectionProvider, WalletProvider } from "@solana/wallet-adapter-react";
import { WalletModalProvider } from "@solana/wallet-adapter-react-ui";
import "@solana/wallet-adapter-react-ui/styles.css";
import { SOLANA_RPC_URL } from "@/lib/config";
import { AuthProvider } from "@/lib/auth";

export default function Providers({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [initError, setInitError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { createSolanaClient } = await import("@metamask/connect-solana");
        const init = createSolanaClient({
          dapp: { name: "BountyMind", url: window.location.origin },
          api: { supportedNetworks: { devnet: SOLANA_RPC_URL } },
          analytics: { enabled: false },
        });
        // Never block the app indefinitely (e.g. no MetaMask extension installed).
        const timeout = new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("timed out after 4s (is the MetaMask extension installed?)")), 4000),
        );
        await Promise.race([init, timeout]);
      } catch (e) {
        // Other Wallet Standard wallets still work; surface the problem instead of hiding it.
        if (!cancelled) setInitError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setReady(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const wallets = useMemo(() => [], []);

  if (!ready) {
    return <div className="p-8 text-sm text-slate-500">Initializing MetaMask Solana connection…</div>;
  }

  return (
    <ConnectionProvider endpoint={SOLANA_RPC_URL}>
      <WalletProvider wallets={wallets} autoConnect>
        <WalletModalProvider>
          <AuthProvider>
            {initError && (
              <div className="border-b border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-900">
                MetaMask Connect could not initialize: {initError}
              </div>
            )}
            {children}
          </AuthProvider>
        </WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}
