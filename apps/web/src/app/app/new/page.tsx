import NewAgreementClient from "@/components/pages/NewAgreementClient";

// Wallet pages render only after MetaMask Connect initializes (see app/app/layout.tsx).
export const instant = false;

export default function NewAgreementPage() {
  return <NewAgreementClient />;
}
