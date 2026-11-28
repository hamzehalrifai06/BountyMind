/**
 * Canonical JSON (RFC 8785 / JCS subset) and SHA-256 hashing for agreement documents.
 *
 * Twin of apps/api/app/canonical.py. Both are verified against
 * packages/shared/hash-vectors.json. Rules:
 * - object keys sorted by UTF-16 code units, recursively
 * - no insignificant whitespace
 * - strings serialized with JSON.stringify
 * - integers only (safe range); floats, NaN, Infinity, lone surrogates rejected
 */

export class CanonicalizationError extends Error {}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function serializeString(value: string): string {
  if (LONE_SURROGATE.test(value)) {
    throw new CanonicalizationError("lone surrogate in string");
  }
  return JSON.stringify(value);
}

function compareUtf16(a: string, b: string): number {
  // JS string comparison is by UTF-16 code units, as JCS requires.
  return a < b ? -1 : a > b ? 1 : 0;
}

function serialize(value: unknown, out: string[]): void {
  if (value === null) {
    out.push("null");
  } else if (value === true) {
    out.push("true");
  } else if (value === false) {
    out.push("false");
  } else if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new CanonicalizationError(
        "only safe integers are allowed; use an integer string for amounts",
      );
    }
    out.push(String(value));
  } else if (typeof value === "string") {
    out.push(serializeString(value));
  } else if (Array.isArray(value)) {
    out.push("[");
    value.forEach((item, i) => {
      if (i) out.push(",");
      serialize(item, out);
    });
    out.push("]");
  } else if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort(compareUtf16);
    out.push("{");
    keys.forEach((k, i) => {
      if (obj[k] === undefined) {
        throw new CanonicalizationError(`undefined value for key ${k}`);
      }
      if (i) out.push(",");
      out.push(serializeString(k));
      out.push(":");
      serialize(obj[k], out);
    });
    out.push("}");
  } else {
    throw new CanonicalizationError(`unsupported type: ${typeof value}`);
  }
}

export function canonicalize(value: unknown): Uint8Array {
  const out: string[] = [];
  serialize(value, out);
  return new TextEncoder().encode(out.join(""));
}

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", data as BufferSource);
  return toHex(digest);
}

export async function hashDocument(
  value: unknown,
): Promise<{ canonical: Uint8Array; hash: string }> {
  const canonical = canonicalize(value);
  return { canonical, hash: await sha256Hex(canonical) };
}

const INTEGER_TOKEN = /^-?(0|[1-9][0-9]*)$/;

/**
 * Parse JSON text with the same number rules as the Python backend: a number token must be
 * written as a plain integer. JSON.parse alone turns "1.0" or "2.5e3" into integers, which
 * would let the frontend accept input the backend rejects. Uses the JSON.parse source-text
 * reviver context (V8 / modern browsers); throws if the runtime cannot provide it.
 */
export function parseStrictJson(text: string): unknown {
  const value = JSON.parse(text, function (this: unknown, _key: string, v: unknown, context?: { source?: string }) {
    if (typeof v === "number") {
      if (context?.source === undefined) {
        throw new CanonicalizationError("runtime cannot verify JSON number tokens");
      }
      if (!INTEGER_TOKEN.test(context.source)) {
        throw new CanonicalizationError(`non-integer number token: ${context.source}`);
      }
    }
    return v;
  } as Parameters<typeof JSON.parse>[1]);
  return value;
}
