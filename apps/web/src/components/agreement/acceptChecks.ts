import type { EscrowMirror } from "@/lib/api";
import type { AgreementDocument } from "@/lib/agreement";
import type { OnChainEscrow } from "@/lib/program";

export interface Check {
  label: string;
  ok: boolean;
  detail?: string;
}

/**
 * Compare the escrow state (backend mirror and, on devnet, a fresh on-chain read) with the
 * agreement document the freelancer is looking at. Acceptance is refused unless every
 * check passes. `localHash` is the hash recomputed in this browser from the displayed document.
 */
export function acceptChecks(
  doc: AgreementDocument,
  localHash: string | null,
  mirror: EscrowMirror | null,
  fresh: OnChainEscrow | null,
  requireFresh: boolean,
  configuredMint: string | null,
): Check[] {
  const checks: Check[] = [];
  const add = (label: string, ok: boolean, detail?: string) => checks.push({ label, ok, detail });

  add("Agreement hash recomputed in this browser", !!localHash, localHash ?? "not computed");

  const sources: [string, { hash: string; version: number; total: string; windows: number[]; ms: { amount: string; deadline: number; criteria: number }[] } | null][] = [
    [
      "backend mirror",
      mirror && {
        hash: mirror.agreement_hash,
        version: mirror.version,
        total: mirror.total_amount,
        windows: [mirror.review_window_secs, mirror.grace_period_secs, mirror.revision_extension_secs],
        ms: mirror.milestones.map((m) => ({ amount: m.amount, deadline: m.deadline, criteria: m.criteria_count })),
      },
    ],
  ];
  if (requireFresh) {
    sources.push([
      "fresh on-chain read",
      fresh && {
        hash: fresh.agreementHash,
        version: fresh.version,
        total: fresh.totalAmount,
        windows: [fresh.reviewWindowSecs, fresh.gracePeriodSecs, fresh.revisionExtensionSecs],
        ms: fresh.milestones.map((m) => ({ amount: m.amount, deadline: m.deadline, criteria: m.criteriaCount })),
      },
    ]);
  }

  for (const [name, s] of sources) {
    if (!s) {
      add(`Escrow state available (${name})`, false, "not found");
      continue;
    }
    add(`Hash matches (${name})`, !!localHash && s.hash === localHash, s.hash);
    add(`Version matches (${name})`, s.version === doc.version, `v${s.version} vs v${doc.version}`);
    add(`Total amount matches (${name})`, s.total === doc.total_amount);
    add(
      `Time windows match (${name})`,
      s.windows[0] === doc.review_window_secs &&
        s.windows[1] === doc.grace_period_secs &&
        s.windows[2] === doc.revision_extension_secs,
    );
    add(`Milestone count matches (${name})`, s.ms.length === doc.milestones.length);
    const msOk = doc.milestones.every(
      (m, i) =>
        s.ms[i] &&
        s.ms[i].amount === m.amount &&
        s.ms[i].deadline === m.deadline &&
        s.ms[i].criteria === m.acceptance_criteria.length,
    );
    add(`Milestone amounts, deadlines and criteria counts match (${name})`, msOk);
  }

  if (requireFresh && fresh) {
    add("Client wallet matches (on-chain)", fresh.client === doc.client_wallet);
    add("Freelancer wallet matches (on-chain)", fresh.freelancer === doc.freelancer_wallet);
    add("Token mint matches (on-chain)", fresh.mint === doc.mint);
    add("Agreement id matches (on-chain)", fresh.agreementId === doc.agreement_id.replace(/-/g, ""));
    add("Escrow awaits acceptance (on-chain)", fresh.status === "AwaitingAcceptance", fresh.status);
  }
  if (configuredMint) add("Mint is the configured BountyMind test mint", doc.mint === configuredMint);
  return checks;
}
