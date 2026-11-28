import { Suspense } from "react";
import AgreementView from "@/components/agreement/AgreementView";

// Wallet pages render only after MetaMask Connect initializes (see app/app/layout.tsx).
export const instant = false;

// The agreement id is only known at request time, so the client view reads it with
// useParams() inside a Suspense boundary (required with cacheComponents).
export default function AgreementPage() {
  return (
    <Suspense fallback={<p className="text-sm text-slate-500">Loading agreement…</p>}>
      <AgreementView />
    </Suspense>
  );
}
