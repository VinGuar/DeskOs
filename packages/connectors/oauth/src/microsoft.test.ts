import { request } from "node:http";
import { FakeClock } from "@deskos/testkit";
import { describe, expect, it } from "vitest";
import { OAuthClient, type OAuthFetch } from "./client.ts";
import { microsoft } from "./providers.ts";
import { signIn } from "./sign-in.ts";

const clock = new FakeClock();
const scopes = ["Mail.Read", "offline_access"];
const answer = (extra: object = {}) => ({
  token_type: "Bearer",
  expires_in: 3599,
  access_token: "a1",
  refresh_token: "r1",
  scope:
    "openid profile https://graph.microsoft.com/User.Read https://graph.microsoft.com/Mail.Read",
  ...extra,
});

/** Signs in with a scripted token endpoint and a browser that comes straight back. */
function setup(answers: { status?: number; body: object }[]) {
  const pages: URL[] = [];
  const sent: { url: string; form: Record<string, string> }[] = [];
  const fetchToken: OAuthFetch = async (url, init) => {
    sent.push({ url, form: Object.fromEntries(new URLSearchParams(String(init.body))) });
    const next = answers.shift();
    if (!next) throw new Error("unexpected request");
    return Response.json(next.body, { status: next.status ?? 200 });
  };
  const client = new OAuthClient({
    provider: microsoft(),
    clientId: "client-1",
    clientSecret: async () => "never sent",
    fetch: fetchToken,
    clock,
  });
  const open = async (address: string) => {
    const page = new URL(address);
    pages.push(page);
    // By number, as a machine may look up "localhost" as ::1 first. The Host header stays as asked.
    const { port, host } = new URL(page.searchParams.get("redirect_uri") ?? "");
    const state = page.searchParams.get("state") ?? "";
    const path = `/?${new URLSearchParams({ code: "c1", state, session_state: "x" })}`;
    await new Promise<void>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path, headers: { host } }, (res) => {
        res.resume();
        res.on("end", resolve);
      });
      req.on("error", reject);
      req.end();
    });
  };
  return { client, pages, sent, start: () => signIn({ client, scopes, open, clock }) };
}

describe("Microsoft", () => {
  it("signs in through localhost without a client secret", async () => {
    const { start, pages, sent } = setup([{ body: answer() }]);
    const tokens = await start();
    expect(tokens).toMatchObject({ provider: "microsoft", refresh_token: "r1", scopes });
    const [page] = pages;
    expect(`${page?.origin}${page?.pathname}`).toBe(
      "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    );
    expect(page?.searchParams.get("scope")).toBe("Mail.Read offline_access");
    expect(page?.searchParams.get("prompt")).toBe("select_account");
    expect(page?.searchParams.get("redirect_uri")).toMatch(/^http:\/\/localhost:\d+$/);
    expect(sent[0]?.url).toBe("https://login.microsoftonline.com/common/oauth2/v2.0/token");
    expect(sent[0]?.form.redirect_uri).toBe(page?.searchParams.get("redirect_uri"));
    expect(sent[0]?.form).not.toHaveProperty("client_secret");
  });

  it.each([
    ["Mail.Read"],
    ["mail.read User.Read"],
    ["https%3A%2F%2Fgraph.microsoft.com%2Fmail.read"],
    [undefined],
  ])("understands the scopes however they are written (%s)", async (scope) => {
    const { start } = setup([{ body: answer({ scope }) }]);
    expect((await start()).scopes).toEqual(scopes);
  });

  it("refuses a sign-in that allows too little or would end within the hour", async () => {
    const elsewhere = "https://graph.evil.example/Mail.Read";
    const less = setup([{ body: answer({ scope: `User.Read ${elsewhere}` }) }]);
    await expect(less.start()).rejects.toThrow("(missing: Mail.Read)");
    const short = setup([{ body: answer({ refresh_token: undefined }) }]);
    await expect(short.start()).rejects.toThrow("(missing: offline_access)");
  });

  it("asks for the same scopes on a refresh and keeps the new refresh token", async () => {
    const { client, start, sent } = setup([
      { body: answer() },
      { body: answer({ access_token: "a2", refresh_token: "r2" }) },
    ]);
    const next = await client.refresh(await start());
    expect(sent[1]?.form).toEqual({
      grant_type: "refresh_token",
      refresh_token: "r1",
      scope: "Mail.Read offline_access",
      client_id: "client-1",
    });
    expect(next).toMatchObject({ access_token: "a2", refresh_token: "r2", scopes });
  });

  it.each([
    ["invalid_client", "unauthorized", /refused the client id: .*Mobile and desktop/],
    ["unauthorized_client", "unauthorized", /refused the client id: /],
    ["consent_required", "unauthorized", /wants you to sign in again/],
    ["interaction_required", "unauthorized", /wants you to sign in again/],
    ["invalid_request", "error", /answered 400 \(invalid_request\)/],
  ])("explains %s", async (error, status, message) => {
    const { start } = setup([{ status: 400, body: { error, error_description: "AADSTS1: x" } }]);
    await expect(start()).rejects.toMatchObject({
      status,
      message: expect.stringMatching(message),
    });
  });

  it("takes one organization, and nothing that could change the address", () => {
    expect(microsoft("contoso.onmicrosoft.com").tokenUrl).toBe(
      "https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/token",
    );
    for (const bad of ["", "..", "a/b", "a?b", "a#b", "a b", "%2e", "-a"]) {
      expect(() => microsoft(bad)).toThrow("not a Microsoft tenant");
    }
  });
});
