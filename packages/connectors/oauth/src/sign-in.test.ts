import { request } from "node:http";
import { FakeClock } from "@deskos/testkit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OAuthClient } from "./client.ts";
import { FakeOAuth } from "./fake-oauth.ts";
import { challengeFor, randomToken } from "./pkce.ts";
import { GOOGLE } from "./providers.ts";
import { DEFAULT_SIGN_IN_MS, signIn } from "./sign-in.ts";

let fake: FakeOAuth;
beforeEach(async () => {
  fake = await new FakeOAuth().start();
});
afterEach(() => fake.stop());

const clock = new FakeClock();
const scopes = ["calendar.read", "mail.read"];
const makeClient = (secret: string | null = null) =>
  new OAuthClient({
    provider: fake.provider,
    clientId: "client-1",
    clientSecret: async () => secret,
    clock,
  });

async function visit(url: string): Promise<{ status: number; text: string }> {
  const res = await fetch(url);
  return { status: res.status, text: await res.text() };
}

/** Node's fetch does not let a test choose the Host header or a malformed path. */
function raw(port: string, path: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

describe("PKCE", () => {
  it("matches the example in RFC 7636", () => {
    const verifier = ["dBjftJeZ4CVP-mB92K27", "uhbUJU1p1r_wW1gFWFOEjXk"].join("");
    const challenge = ["E9Melhoa2OwvFrEMTJgu", "CHaoeK1t8URWbuGJSstw-cM"].join("");
    expect(challengeFor(verifier)).toBe(challenge);
  });

  it("makes a new verifier of a legal shape each time", () => {
    expect(randomToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken()).not.toBe(randomToken());
  });
});

describe("signIn", () => {
  it("trades the browser's code for tokens", async () => {
    let page = "";
    let answer = { status: 0, text: "" };
    const tokens = await signIn({
      client: makeClient(),
      scopes,
      clock,
      open: async (url) => {
        page = url;
        answer = await visit(fake.approve(url));
      },
    });
    expect(tokens).toEqual({
      version: 1,
      provider: "fake",
      client_id: "client-1",
      access_token: "access-3",
      expires_at: clock.now() + 3_600_000,
      refresh_token: "refresh-2",
      scopes,
    });
    expect(answer).toMatchObject({ status: 200, text: expect.stringContaining("Close this tab") });
    const params = new URL(page).searchParams;
    expect(params.get("prompt")).toBe("consent");
    expect(params.get("scope")).toBe("calendar.read mail.read");
    // The provider's extras cannot replace the standard parameters.
    expect(params.get("state")).toMatch(/^[\w-]{43}$/);
    const redirect = params.get("redirect_uri") ?? "";
    expect(redirect).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.type).toBe("application/x-www-form-urlencoded");
    expect(fake.calls[0]?.form).not.toHaveProperty("client_secret");
    expect(page).not.toContain(fake.calls[0]?.form.code_verifier);
    // The port is closed again.
    await expect(fetch(redirect)).rejects.toThrow();
  });

  it("sends the client secret when there is one", async () => {
    fake.secret = "hush";
    const open = async (url: string) => void (await visit(fake.approve(url)));
    await expect(signIn({ client: makeClient("hush"), scopes, clock, open })).resolves.toBeTruthy();
    await expect(signIn({ client: makeClient(), scopes, clock, open })).rejects.toMatchObject({
      status: "error",
      message: expect.stringContaining("may need its client secret"),
    });
    await expect(signIn({ client: makeClient("no"), scopes, clock, open })).rejects.toMatchObject({
      status: "unauthorized",
      code: "invalid_client",
    });
  });

  it("ignores everything on its port that is not the owner's redirect", async () => {
    const seen: number[] = [];
    let again = 0;
    const tokens = await signIn({
      client: makeClient(),
      scopes,
      clock,
      open: async (url) => {
        const good = new URL(fake.approve(url));
        const at = (change: (u: URL) => void) => {
          const copy = new URL(good);
          change(copy);
          return copy.href;
        };
        const tries = [
          at((u) => u.searchParams.set("state", "x".repeat(43))),
          at((u) => u.searchParams.set("state", "short")),
          at((u) => u.searchParams.delete("state")),
          at((u) => u.searchParams.append("state", "twice")),
          at((u) => u.searchParams.append("code", "twice")),
          at((u) => u.searchParams.delete("code")),
          at((u) => {
            u.search = "?error=access_denied&state=wrong";
          }),
          at((u) => {
            u.pathname = "/favicon.ico";
          }),
        ];
        for (const t of tries) seen.push((await visit(t)).status);
        seen.push((await fetch(good, { method: "POST" })).status);
        const target = good.pathname + good.search;
        seen.push(await raw(good.port, target, { host: `evil.example:${good.port}` }));
        seen.push(await raw(good.port, "//"));
        const [first, second] = await Promise.all([visit(good.href), visit(good.href)]);
        expect([first.status, second.status].sort()).toEqual([200, 400]);
        again++;
      },
    });
    expect(tokens.access_token).toMatch(/^access-/);
    expect(seen).toEqual([400, 400, 400, 400, 400, 400, 400, 404, 405, 400, 400]);
    expect(again).toBe(1);
    expect(fake.calls).toHaveLength(1);
  });

  it.each([
    ["access_denied", "unauthorized", "the Fake sign-in was declined"],
    ["admin_policy_enforced", "unauthorized", "administrator"],
    ["server_error", "error", "did not allow the sign-in (server_error)"],
    ["<b>Call 555</b>", "error", "Fake did not allow the sign-in"],
  ])("says why the page came back with %s", async (error, status, message) => {
    let shown = "";
    const attempt = signIn({
      client: makeClient(),
      scopes,
      clock,
      open: async (url) => {
        const back = new URL(fake.approve(url));
        back.searchParams.delete("code");
        back.searchParams.set("error", error);
        shown = (await visit(back.href)).text;
      },
    });
    await expect(attempt).rejects.toMatchObject({
      status,
      message: expect.stringContaining(message),
    });
    await expect(attempt).rejects.not.toThrow("555");
    expect(shown).not.toContain(error);
    expect(fake.calls).toEqual([]);
  });

  it("fails when the owner allowed only part of it", async () => {
    fake.allow = "calendar.read";
    const open = async (url: string) => void (await visit(fake.approve(url)));
    await expect(signIn({ client: makeClient(), scopes, clock, open })).rejects.toMatchObject({
      status: "unauthorized",
      message: expect.stringContaining("missing: mail.read"),
    });
  });

  it("gives up when nobody finishes, and frees the port", async () => {
    const own = new FakeClock();
    let redirect = "";
    const attempt = signIn({
      client: makeClient(),
      scopes,
      clock: own,
      open: (url) => {
        redirect = new URL(url).searchParams.get("redirect_uri") ?? "";
        own.advance(DEFAULT_SIGN_IN_MS);
      },
    });
    await expect(attempt).rejects.toThrow("not finished in time");
    await expect(fetch(redirect)).rejects.toThrow();
  });

  it("stops when aborted or when the page cannot be opened", async () => {
    const stop = new AbortController();
    const base = { client: makeClient(), scopes, clock };
    await expect(
      signIn({ ...base, signal: stop.signal, open: () => stop.abort(new Error("stopped")) }),
    ).rejects.toThrow("stopped");
    await expect(signIn({ ...base, signal: stop.signal, open: () => {} })).rejects.toThrow(
      "stopped",
    );
    await expect(
      signIn({
        ...base,
        open: () => {
          throw new Error("no browser");
        },
      }),
    ).rejects.toThrow("no browser");
    await expect(signIn({ ...base, scopes: [], open: () => {} })).rejects.toThrow("scope");
  });

  it("does not wait for the browser to close", async () => {
    const tokens = await signIn({
      client: makeClient(),
      scopes,
      clock,
      open: async (url) => {
        await visit(fake.approve(url));
        await new Promise(() => {});
      },
    });
    expect(tokens.scopes).toEqual(scopes);
  });
});

describe("Google", () => {
  it("asks for a refresh token at Google's own addresses", () => {
    const client = new OAuthClient({ provider: GOOGLE, clientId: "client-1" });
    const url = new URL(
      client.authorizeUrl({
        redirectUri: "http://127.0.0.1:1234",
        scopes: ["a", "b"],
        state: "s",
        challenge: "c",
      }),
    );
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      access_type: "offline",
      prompt: "consent",
      client_id: "client-1",
      redirect_uri: "http://127.0.0.1:1234",
      response_type: "code",
      scope: "a b",
      state: "s",
      code_challenge: "c",
      code_challenge_method: "S256",
    });
  });
});
