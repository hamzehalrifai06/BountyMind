import Providers from "@/components/Providers";
import AppHeader from "@/components/AppHeader";

// The wallet section deliberately renders nothing until MetaMask Connect Solana has
// initialized (createSolanaClient must resolve before WalletProvider mounts), so navigations
// into it are allowed to block. This opts the segment out of instant-navigation validation.
export const instant = false;

export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <Providers>
      <AppHeader />
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6">{children}</main>
    </Providers>
  );
}
