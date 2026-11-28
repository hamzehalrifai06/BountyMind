// Cross-language hash check: the TypeScript canonicalizer must reproduce every
// vector in packages/shared/hash-vectors.json byte for byte.
// Run: node --test tests/hash/
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canonicalize, hashDocument, CanonicalizationError, parseStrictJson } from "../../apps/web/src/lib/canonical.ts";
import { formatAmount, parseAmount } from "../../apps/web/src/lib/agreement.ts";

const vectors = JSON.parse(
  readFileSync(new URL("../../packages/shared/hash-vectors.json", import.meta.url), "utf8"),
);

for (const v of vectors.valid) {
  test(`valid: ${v.name}`, async () => {
    const { canonical, hash } = await hashDocument(v.input);
    assert.equal(new TextDecoder().decode(canonical), v.canonical);
    assert.equal(hash, v.sha256);
  });
}

for (const v of vectors.invalid) {
  test(`invalid: ${v.name}`, () => {
    assert.throws(() => canonicalize(parseStrictJson(v.input_json)), CanonicalizationError);
  });
}

test("equivalent inputs share one canonical form", () => {
  for (const text of vectors.equivalent.inputs_json) {
    assert.equal(new TextDecoder().decode(canonicalize(parseStrictJson(text))), vectors.equivalent.canonical);
  }
});

test("modifying any field changes the hash", async () => {
  const sample = vectors.valid.find((v: { name: string }) => v.name === "sample agreement document");
  const changed = structuredClone(sample.input);
  changed.milestones[1].amount = "500000001";
  const { hash } = await hashDocument(changed);
  assert.notEqual(hash, sample.sha256);
});


test("amount helpers use integer base units only", () => {
  assert.equal(parseAmount("250"), "250000000");
  assert.equal(parseAmount("0.000001"), "1");
  assert.equal(parseAmount("1.5"), "1500000");
  assert.equal(parseAmount("0"), null);
  assert.equal(parseAmount("1.0000001"), null);
  assert.equal(parseAmount("-1"), null);
  assert.equal(formatAmount("250000000"), "250");
  assert.equal(formatAmount("1500000"), "1.5");
  assert.equal(formatAmount("1"), "0.000001");
});
