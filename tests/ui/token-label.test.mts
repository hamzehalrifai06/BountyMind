// The UI must name the token BMT (the deployed Devnet test mint), never the old "tUSDC" label.
// Run: node --test tests/ui/   (from the repository root)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { TOKEN_LABEL, TOKEN_DECIMALS } = await import("../../apps/web/src/lib/agreement.ts");
const SRC = fileURLToPath(new URL("../../apps/web/src/", import.meta.url));

function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* sources(p);
    else if (/\.(ts|tsx)$/.test(name)) yield p;
  }
}

test("token label is BMT, a test token with no real value", () => {
  assert.match(TOKEN_LABEL, /^BMT \(/);
  assert.match(TOKEN_LABEL, /test token/);
  assert.match(TOKEN_LABEL, /no real value/);
  assert.equal(TOKEN_DECIMALS, 6);
});

test("no user-facing source still says tUSDC or presents the token as USDC", () => {
  const offenders: string[] = [];
  for (const file of sources(SRC)) {
    const text = readFileSync(file, "utf8");
    if (/tUSDC/.test(text) || /\bUSDC\b/.test(text)) offenders.push(file);
  }
  assert.deepEqual(offenders, []);
});

test("amount displays in components use the BMT unit", () => {
  for (const rel of ["components/agreement/DocumentView.tsx", "components/agreement/MilestoneCard.tsx", "components/pages/DashboardClient.tsx"]) {
    assert.match(readFileSync(join(SRC, rel), "utf8"), /BMT/, rel);
  }
});
