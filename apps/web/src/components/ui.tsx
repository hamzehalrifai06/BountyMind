"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { MilestoneStatusName } from "@/lib/api";

/** Panel kinds keep the four kinds of information visually distinct. */
export type PanelKind = "offchain" | "ai" | "onchain" | "simulated" | "tx" | "neutral";

const PANEL_STYLES: Record<PanelKind, { box: string; tag: string; label: string }> = {
  offchain: { box: "border-slate-200 bg-white", tag: "bg-slate-100 text-slate-700 ring-1 ring-slate-200", label: "Off-chain agreement" },
  ai: { box: "border-violet-200 bg-violet-50/50", tag: "bg-violet-100 text-violet-800 ring-1 ring-violet-200", label: "AI recommendation — advisory only" },
  onchain: { box: "border-emerald-200 bg-white", tag: "bg-emerald-50 text-emerald-800 ring-1 ring-emerald-200", label: "On-chain escrow · Solana Devnet" },
  simulated: { box: "border-amber-300 bg-amber-50/40", tag: "bg-amber-100 text-amber-900 ring-1 ring-amber-300", label: "Simulated escrow — no real transactions" },
  tx: { box: "border-slate-200 bg-white", tag: "bg-sky-50 text-sky-800 ring-1 ring-sky-200", label: "Transaction results" },
  neutral: { box: "border-slate-200 bg-white", tag: "bg-slate-100 text-slate-700", label: "" },
};

export function Panel({
  kind,
  title,
  label,
  children,
  actions,
}: {
  kind: PanelKind;
  title?: string;
  label?: string;
  children: ReactNode;
  actions?: ReactNode;
}) {
  const s = PANEL_STYLES[kind];
  const tag = label ?? s.label;
  return (
    <section className={`rounded-2xl border ${s.box} p-5 shadow-[0_1px_2px_rgba(19,32,58,0.04),0_4px_16px_-8px_rgba(19,32,58,0.08)] sm:p-6`}>
      {(tag || title || actions) && (
        <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-1.5">
            {tag && (
              <span className={`inline-block rounded-md px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide ${s.tag}`}>
                {tag}
              </span>
            )}
            {title && <h2 className="text-lg font-semibold tracking-tight text-slate-900">{title}</h2>}
          </div>
          {actions}
        </div>
      )}
      {children}
    </section>
  );
}

export type ButtonVariant = "primary" | "accent" | "secondary" | "danger" | "ghost";

export function buttonClass(variant: ButtonVariant = "primary", size: "md" | "lg" = "md") {
  const styles = {
    primary: "bg-slate-900 text-white shadow-sm hover:bg-slate-800",
    accent: "bg-emerald-600 text-white shadow-sm hover:bg-emerald-700",
    secondary: "border border-slate-300 bg-white text-slate-800 hover:border-slate-400 hover:bg-slate-50",
    danger: "bg-rose-700 text-white shadow-sm hover:bg-rose-800",
    ghost: "text-slate-700 hover:bg-slate-100",
  }[variant];
  const sizes = size === "lg" ? "px-5 py-2.5 text-sm" : "px-3.5 py-2 text-sm";
  return `inline-flex items-center justify-center gap-2 rounded-lg font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${sizes} ${styles}`;
}

export function Button({
  children,
  onClick,
  disabled,
  variant = "primary",
  size = "md",
  type = "button",
  title,
}: {
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  variant?: ButtonVariant;
  size?: "md" | "lg";
  type?: "button" | "submit";
  title?: string;
}) {
  return (
    <button type={type} onClick={onClick} disabled={disabled} title={title} className={buttonClass(variant, size)}>
      {children}
    </button>
  );
}

export function Spinner({ className = "" }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={`inline-block h-4 w-4 animate-spin rounded-full border-2 border-current border-r-transparent ${className}`}
    />
  );
}

export function Loading({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-6 text-sm text-slate-600">
      <Spinner className="text-emerald-600" /> {children}
    </div>
  );
}

export function ErrorBox({ error }: { error: string | null | undefined }) {
  if (!error) return null;
  return (
    <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-900 whitespace-pre-wrap break-words">
      <strong className="font-semibold">Something went wrong. </strong>
      {error}
    </div>
  );
}

export function Notice({ children, tone = "info" }: { children: ReactNode; tone?: "info" | "warn" | "ok" }) {
  const cls = {
    info: "border-sky-200 bg-sky-50 text-sky-900",
    warn: "border-amber-300 bg-amber-50 text-amber-900",
    ok: "border-emerald-200 bg-emerald-50 text-emerald-900",
  }[tone];
  return <div className={`rounded-lg border px-3 py-2 text-sm ${cls}`}>{children}</div>;
}

export function Badge({ children, tone = "slate" }: { children: ReactNode; tone?: string }) {
  const map: Record<string, string> = {
    slate: "bg-slate-100 text-slate-700 ring-slate-200",
    green: "bg-emerald-50 text-emerald-800 ring-emerald-200",
    amber: "bg-amber-50 text-amber-900 ring-amber-300",
    red: "bg-rose-50 text-rose-800 ring-rose-200",
    blue: "bg-sky-50 text-sky-800 ring-sky-200",
    violet: "bg-violet-50 text-violet-800 ring-violet-200",
    navy: "bg-slate-900 text-white ring-slate-900",
  };
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${map[tone] ?? map.slate}`}>
      {children}
    </span>
  );
}

/** One visual language for milestone states, used in the timeline and the dashboard. */
export const MILESTONE_STATUS: Record<
  MilestoneStatusName,
  { label: string; tone: string; dot: string; help: string }
> = {
  Pending: { label: "In progress", tone: "slate", dot: "bg-white border-slate-300", help: "Waiting for the freelancer to submit work." },
  Submitted: { label: "In review", tone: "blue", dot: "bg-sky-500 border-sky-500", help: "Work submitted; the client is reviewing it." },
  Paid: { label: "Paid", tone: "green", dot: "bg-emerald-500 border-emerald-500", help: "Payment released to the freelancer." },
  Refunded: { label: "Refunded", tone: "violet", dot: "bg-violet-400 border-violet-400", help: "Returned to the client after the deadline and grace period." },
  Disputed: { label: "Disputed — frozen", tone: "red", dot: "bg-rose-600 border-rose-600", help: "Rejected twice. Funds stay locked in the escrow." },
};

export function StatusPill({ status }: { status: MilestoneStatusName }) {
  const s = MILESTONE_STATUS[status];
  return <Badge tone={s.tone}>{s.label}</Badge>;
}

export function EmptyState({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="rounded-2xl border border-dashed border-slate-300 bg-white/60 px-6 py-10 text-center">
      <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200">
        <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden>
          <path d="M4 5h12M4 10h12M4 15h7" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      </div>
      <h3 className="font-semibold text-slate-900">{title}</h3>
      {children && <div className="mx-auto mt-1 max-w-md text-sm text-slate-600">{children}</div>}
      {action && <div className="mt-4 flex justify-center">{action}</div>}
    </div>
  );
}

/** Explains why an action is not available right now. */
export function Unavailable({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-start gap-2 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600 ring-1 ring-inset ring-slate-200">
      <svg width="14" height="14" viewBox="0 0 20 20" fill="none" className="mt-px shrink-0 text-slate-400" aria-hidden>
        <circle cx="10" cy="10" r="8" stroke="currentColor" strokeWidth="1.8" />
        <path d="M10 6v5M10 14h.01" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      </svg>
      <span>{children}</span>
    </p>
  );
}

/* ---------------- Confirmation dialog for financial / irreversible actions ---------------- */

export interface ConfirmOptions {
  title: string;
  body: ReactNode;
  confirmLabel: string;
  tone?: "primary" | "accent" | "danger";
  /** A short line rendered as a fine-print note (e.g. "Simulated — no funds move"). */
  note?: ReactNode;
}

function ConfirmDialog({ opts, onClose }: { opts: ConfirmOptions; onClose: (ok: boolean) => void }) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/40 p-4 backdrop-blur-[2px] sm:items-center">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-2xl"
      >
        <h2 id="confirm-title" className="text-lg font-semibold text-slate-900">
          {opts.title}
        </h2>
        <div className="mt-2 space-y-2 text-sm text-slate-700">{opts.body}</div>
        {opts.note && <div className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900 ring-1 ring-amber-200">{opts.note}</div>}
        <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button ref={cancelRef} type="button" className={buttonClass("secondary")} onClick={() => onClose(false)}>
            Go back
          </button>
          <button type="button" className={buttonClass(opts.tone ?? "primary")} onClick={() => onClose(true)}>
            {opts.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

/** `const { confirm, dialog } = useConfirm()`; render `dialog`, then `if (await confirm({...})) ...`. */
export function useConfirm() {
  const [req, setReq] = useState<{ opts: ConfirmOptions; resolve: (ok: boolean) => void } | null>(null);
  const confirm = useCallback(
    (opts: ConfirmOptions) => new Promise<boolean>((resolve) => setReq({ opts, resolve })),
    [],
  );
  const close = useCallback(
    (ok: boolean) => {
      setReq((r) => {
        r?.resolve(ok);
        return null;
      });
    },
    [],
  );
  const dialog = req ? <ConfirmDialog opts={req.opts} onClose={close} /> : null;
  return { confirm, dialog };
}

/* ---------------- Misc ---------------- */

/** Only https links are rendered as anchors; everything else is shown as plain text. */
export function SafeLink({ href, children }: { href: string; children?: ReactNode }) {
  let ok = false;
  try {
    ok = new URL(href).protocol === "https:";
  } catch {
    ok = false;
  }
  if (!ok) return <span className="break-all font-mono text-xs text-slate-600">{href}</span>;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer nofollow" className="break-all text-sky-700 underline decoration-sky-300 underline-offset-2 hover:text-sky-900">
      {children ?? href}
    </a>
  );
}

export function Mono({ children }: { children: ReactNode }) {
  return <span className="break-all font-mono text-xs">{children}</span>;
}

export function shortKey(k: string, n = 4) {
  return k.length > 2 * n + 1 ? `${k.slice(0, n)}…${k.slice(-n)}` : k;
}

/** Current unix time in seconds, updated every second. */
export function useNow(): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

export function formatDuration(secs: number): string {
  const s = Math.max(0, Math.floor(secs));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (d) return `${d}d ${h}h ${m}m`;
  if (h) return `${h}h ${m}m ${r}s`;
  if (m) return `${m}m ${r}s`;
  return `${r}s`;
}

export function formatTime(unix: number): string {
  if (!unix) return "—";
  return new Date(unix * 1000).toLocaleString();
}

export const DEMO_SIM_BANNER = "DEMO MODE — NO REAL SOLANA TRANSACTIONS";

export function SimulationBanner() {
  return (
    <div className="sticky top-2 z-20 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 rounded-xl border shadow-sm border-amber-300 bg-amber-100 px-4 py-2 text-center text-sm text-amber-950">
      <strong className="font-semibold tracking-wide">{DEMO_SIM_BANNER}</strong>
      <span className="text-amber-900">· state changes are simulated by the backend · no funds are deposited or paid</span>
    </div>
  );
}
