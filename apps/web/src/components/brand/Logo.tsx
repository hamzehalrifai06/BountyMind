/**
 * BountyMind brand mark: a shield-shaped vault (the escrow) with a check (the agreement met)
 * and a small gold seal (the binding agreement hash). Original vector; no external assets.
 */
export function LogoMark({ size = 32, className = "" }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      role="img"
      aria-label="BountyMind"
      className={className}
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        d="M16 2.5 4.5 6.8v8.6c0 7.1 4.9 12.4 11.5 14.6 6.6-2.2 11.5-7.5 11.5-14.6V6.8L16 2.5Z"
        fill="#13203a"
      />
      <path
        d="M16 5.4 7.3 8.6v6.8c0 5.6 3.7 9.9 8.7 11.8 5-1.9 8.7-6.2 8.7-11.8V8.6L16 5.4Z"
        fill="none"
        stroke="#42bf97"
        strokeOpacity=".35"
        strokeWidth="1"
      />
      <path d="m11 16.2 3.4 3.4 6.8-7.3" fill="none" stroke="#42bf97" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="24.6" cy="6.2" r="2.6" fill="#c2922a" stroke="#faf8f3" strokeWidth="1.2" />
    </svg>
  );
}

export function Wordmark({ size = 30, tagline = false }: { size?: number; tagline?: boolean }) {
  return (
    <span className="inline-flex items-center gap-2.5">
      <LogoMark size={size} />
      <span className="flex flex-col leading-none">
        <span className="text-lg font-semibold tracking-tight text-slate-900">
          Bounty<span className="text-emerald-600">Mind</span>
        </span>
        {tagline && <span className="mt-1 text-[11px] font-medium text-slate-500">The agreement is the escrow</span>}
      </span>
    </span>
  );
}
