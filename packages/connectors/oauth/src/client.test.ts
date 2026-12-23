import { FakeClock } from "@deskos/testkit";
import { describe, expect, it } from "vitest";
import { OAuthClient, type OAuthFetch } from "./client.ts";
import type { OAuthProvider } from "./providers.ts";
import type { TokenSet } from "./tokens.ts";

const provider: OAuthProvider = {
  id: "svc",
  name: "Service",
  authorizeUrl: "https://svc.example/authorize",
  tokenUrl: "https://svc.example/token",
  revokeUrl: null,
  authorizeParams: {},
};
const tokens: TokenSet = {
  version: 1,
  provider: "svc",
  client_id: "client-1",
  access_token: "old-access",
  expires_at: 0,
  refresh_token: "old-refresh",
  scopes: ["read"],
};

function make(fetch: OAuthFetch, clock = new FakeClock()) {
  return new OAuthClient({ provider, clientId: "client-1", fetch, clock });
}

const failing = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  make(async () => Response.json(body, { status, headers })).refresh(tokens);

describe("OAuthClient", () => {
  it.each([
    [400, "invalid_grant", "unauthorized", /sign in again/],
    [401, "invalid_client", "unauthorized", /client id or its secret/],
    [400, "admin_policy_enforced", "unauthorized", /administrator/],
    [400, "unsupported_grant_type", "error", /answered 400 \(unsupported_grant_type\)/],
    [302, undefined, "error", /answered 302/],
  ])("maps %i %s", async (status, error, kind, message) => {
    const headers = { location: "https://elsewhere.example/" };
    await expect(failing(status, { error }, headers)).rejects.toMatchObject({
      name: "OAuthFailure",
      status: kind,
      message: expect.stringMatching(message),
    });
  });

  it("never repeats the service's text or a token", async () => {
    const body = { error: "Visit evil.example", error_description: "old-refresh is bad" };
    const err = await failing(400, body).catch((e: unknown) => e);
    expect(String(err)).toBe("OAuthFailure: Service answered 400 to a sign-in request");
  });

  it.each([
    ["30", 30_000],
    ["999999", 3_600_000],
    ["soon", 60_000],
  ])("waits as told by retry-after %s", async (value, retryAfterMs) => {
    await expect(failing(429, {}, { "retry-after": value })).rejects.toMatchObject({
      status: "rate_limited",
      retryAfterMs,
    });
  });

  it("names the fields it cannot read, not their values", async () => {
    const good = { access_token: "a", token_type: "Bearer" };
    const cases = [
      [{ ...good, access_token: "two words" }, "access_token"],
      [{ ...good, token_type: "mac" }, "token_type"],
      [{ ...good, expires_in: "soon" }, "expires_in"],
    ] as const;
    for (const [body, field] of cases) {
      const err = await failing(200, body).catch((e: unknown) => e);
      expect(String(err)).toBe(
        `OAuthFailure: Service sent a token answer DeskOS cannot read: ${field}`,
      );
    }
    const text = make(async () => new Response("<html>")).refresh(tokens);
    await expect(text).rejects.toThrow("cannot read");
    const huge = make(async () => new Response("x".repeat(300_000))).refresh(tokens);
    await expect(huge).rejects.toThrow("cannot read");
  });

  it("hides fetch's own error text, keeping the system code", async () => {
    const down = make(async () => {
      throw new TypeError("failed with old-refresh", { cause: { code: "ENOTFOUND" } });
    });
    const err = await down.refresh(tokens).catch((e: unknown) => e);
    expect(String(err)).toBe("OAuthFailure: could not reach Service (ENOTFOUND)");
  });

  const hanging: OAuthFetch = (_url, init) =>
    new Promise((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });

  it("gives up on a service that does not answer", async () => {
    const clock = new FakeClock();
    const attempt = make((url, init) => {
      queueMicrotask(() => clock.advance(30_000));
      return hanging(url, init);
    }, clock).refresh(tokens);
    await expect(attempt).rejects.toThrow("Service did not answer in time");
  });

  it("stops an exchange when aborted", async () => {
    const stop = new AbortController();
    const grant = { code: "c", verifier: "v", redirectUri: "http://127.0.0.1:1", scopes: [] };
    const client = make((url, init) => {
      queueMicrotask(() => stop.abort(new Error("stopped")));
      return hanging(url, init);
    });
    await expect(client.exchange(grant, stop.signal)).rejects.toThrow("stopped");
    await expect(client.exchange(grant, stop.signal)).rejects.toThrow("stopped");
  });

  it("has nothing to do where tokens cannot be revoked", async () => {
    const client = make(async () => {
      throw new Error("no call expected");
    });
    await expect(client.revoke(tokens)).resolves.toBeUndefined();
  });

  it("refuses plain http and client ids that cannot be one", () => {
    const http = { ...provider, tokenUrl: "http://svc.example/token" };
    expect(() => new OAuthClient({ provider: http, clientId: "c" })).toThrow("https");
    expect(() => new OAuthClient({ provider, clientId: "" })).toThrow("not a Service client id");
    expect(() => new OAuthClient({ provider, clientId: "a b" })).toThrow("not a Service client id");
  });
});
