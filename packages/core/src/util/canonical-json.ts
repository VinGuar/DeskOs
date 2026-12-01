import { createHash } from "node:crypto";

/**
 * JSON with object keys sorted at every level, so equal values always give
 * equal text. Follows JSON.stringify otherwise (undefined object fields are
 * dropped), but throws on values JSON cannot represent faithfully: functions,
 * symbols, bigints, non-finite numbers, and a top-level undefined.
 */
export function canonicalJson(value: unknown): string {
  const text = JSON.stringify(value, (_key, v: unknown) => {
    switch (typeof v) {
      case "function":
      case "symbol":
      case "bigint":
        throw new TypeError(`canonicalJson: cannot encode a ${typeof v}`);
      case "number":
        if (!Number.isFinite(v)) throw new TypeError(`canonicalJson: cannot encode ${v}`);
        return v;
      case "object":
        if (v === null || Array.isArray(v)) return v;
        return Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        );
      default:
        return v;
    }
  });
  if (text === undefined) throw new TypeError("canonicalJson: cannot encode undefined");
  return text;
}

/** Hex sha256 of canonicalJson(value). */
export function sha256Json(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}
