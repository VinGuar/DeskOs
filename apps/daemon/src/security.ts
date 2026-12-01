import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** Hosts the daemon answers to. It binds 127.0.0.1 only; `localhost` is what people type. */
const LOCAL_HOSTS = ["127.0.0.1", "localhost"] as const;

export const WS_PROTOCOL = "deskos.v1";
export const WS_TOKEN_PREFIX = "deskos.token.";

/** 32 random bytes, base64url. */
export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

export function isWellFormedToken(token: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(token);
}

/** Constant-time comparison. Hashing first makes the lengths equal. */
export function tokensEqual(given: string, expected: string): boolean {
  const a = createHash("sha256").update(given, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

/** DNS rebinding defense: the Host header must name this daemon exactly. */
export function hostAllowed(host: string | undefined | null, port: number): boolean {
  if (!host) return false;
  return LOCAL_HOSTS.some((h) => host.toLowerCase() === `${h}:${port}`);
}

/** An Origin, when sent, must be the daemon's own. Absent is allowed (non-browser clients). */
export function originAllowed(origin: string | undefined | null, port: number): boolean {
  if (origin === undefined || origin === null) return true;
  return LOCAL_HOSTS.some((h) => origin.toLowerCase() === `http://${h}:${port}`);
}

/** The token from `Authorization: Bearer <token>`, or null. */
export function bearerToken(header: string | undefined | null): string | null {
  if (!header) return null;
  const match = /^Bearer ([A-Za-z0-9_-]{1,200})$/.exec(header.trim());
  return match?.[1] ?? null;
}

/** Splits `Sec-WebSocket-Protocol` into the offered protocols. */
export function offeredProtocols(header: string | undefined | null): string[] {
  if (!header) return [];
  return header
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

/** The token offered as a `deskos.token.<token>` subprotocol, or null. */
export function protocolToken(protocols: readonly string[]): string | null {
  const offered = protocols.filter((p) => p.startsWith(WS_TOKEN_PREFIX));
  if (offered.length !== 1) return null;
  return (offered[0] as string).slice(WS_TOKEN_PREFIX.length) || null;
}

export function contentSecurityPolicy(port: number): string {
  const sockets = LOCAL_HOSTS.map((h) => `ws://${h}:${port}`).join(" ");
  return [
    "default-src 'self'",
    `connect-src 'self' ${sockets}`,
    "img-src 'self' data:",
    "style-src 'self'",
    "script-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}
