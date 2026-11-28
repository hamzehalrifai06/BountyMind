import DashboardClient from "@/components/pages/DashboardClient";

// Wallet pages render only after MetaMask Connect initializes (see app/app/layout.tsx).
export const instant = false;

export default function DashboardPage() {
  return <DashboardClient />;
}
