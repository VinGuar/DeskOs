import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** 32 random bytes as 43 URL-safe characters: a PKCE verifier (RFC 7636) or a `state`. */
export function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

/** The S256 challenge for a verifier. */
export function challengeFor(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

export function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}
