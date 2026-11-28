import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "BountyMind",
  description:
    "AI clarifies the agreement. The smart contract enforces payment rules. Humans make decisions. Milestone escrow on Solana Devnet.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className="h-full antialiased">
      <body className="flex min-h-full flex-col">{children}</body>
    </html>
  );
}
