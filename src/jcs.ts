/**
 * RFC 8785 canonical JSON and Buldoz hashes (`sha256:` + hex of the JCS
 * bytes). JCS is ECMAScript's own JSON serialization with sorted keys
 * (UTF-16 code unit order): JSON.stringify for strings and numbers.
 */
import { createHash, createHmac } from "node:crypto";

export function canonicalize(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw new TypeError(`JCS: ${value} is not a JSON number`);
      return JSON.stringify(value); // -0 → "0", ES number serialization
    case "string":
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) return "[" + value.map(canonicalize).join(",") + "]";
      const entries = Object.keys(value as Record<string, unknown>)
        .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + canonicalize((value as Record<string, unknown>)[k]));
      return "{" + entries.join(",") + "}";
    }
    default:
      throw new TypeError(`JCS: a ${typeof value} is not a JSON value`);
  }
}

export function digest(value: unknown): string {
  return "sha256:" + createHash("sha256").update(canonicalize(value), "utf8").digest("hex");
}

export function hmacHex(key: Uint8Array, text: string): string {
  return createHmac("sha256", key).update(text, "utf8").digest("hex");
}
