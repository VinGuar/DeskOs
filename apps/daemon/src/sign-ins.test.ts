import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import path from "node:path";
import type { HttpFetch } from "@deskos/connector-google";
import { PackCatalog } from "@deskos/core";
import { FakeOsAdapter } from "@deskos/os-fake";
import { FakeKeychain, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { connect, howToConnect, signInConnector, signOutConnector } from "./connect.ts";
import { builtInConnectors } from "./connectors.ts";
import { Daemon } from "./daemon.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** Built at runtime so scanners never see a literal. */
const SECRET = ["fake", "client", "value"].join("-");

const clientId = (project: number, name = "abc") => `${project}-${name}.apps.googleusercontent.com`;
const gcal = { id: "gcal", kind: "calendar", provider: "google", client_id: clientId(1) };
const gmail = { id: "gmail", kind: "email", provider: "google", client_id: clientId(1) };
const gdocs = { id: "gdocs", kind: "docs", provider: "google", client_id: clientId(1) };
const gh = { id: "gh", kind: "vcs", provider: "github", repositories: ["octo/garden"] };

/** One message, from Ann. A sent one gets an id too. */
function gmailAnswer(pathname: string): object {
  if (pathname.endsWith("/profile")) return { historyId: "1000", emailAddress: "me@example.com" };
  const headers = [{ name: "From", value: "Ann <ann@example.com>" }];
  return { id: "m1", threadId: "t1", labelIds: ["INBOX"], payload: { headers } };
}

/** Google's sign-in, calendar, mail, and Drive, as far as DeskOS uses them. */
function fakeGoogle() {
  const google = {
    calls: [] as string[],
    /** What the token endpoint wants. Null: a client without a secret. */
    secret: null as string | null,
    revokeStatus: 200,
    /** Access tokens that work, and the scopes each one has. */
    live: new Map<string, string>(),
    /** The token endpoint never answers, until the caller gives up. */
    hang: false,
    issued: [] as string[],
    /** The forms `/revoke` got. */
    revokes: [] as Record<string, string>[],
    /** The owner allows it in the browser. Returns the page they land on. */
    async approve(url: string, answer: Record<string, string> = {}): Promise<number> {
      const page = new URL(url);
      expect(page.origin).toBe("https://accounts.google.com");
      const q = page.searchParams;
      const code = `code-${codes.size + 1}`;
      codes.set(code, {
        challenge: q.get("code_challenge"),
        scope: q.get("scope") ?? "",
        client: q.get("client_id"),
        redirect: q.get("redirect_uri"),
      });
      const back = new URL(q.get("redirect_uri") ?? "");
      const params = Object.keys(answer).length > 0 ? answer : { code };
      back.search = String(new URLSearchParams({ state: q.get("state") ?? "", ...params }));
      return (await fetch(back)).status;
    },
    fetch: (async (href, init) => {
      const url = new URL(href);
      google.calls.push(url.host + url.pathname);
      const form = new URLSearchParams(String(init.body ?? ""));
      if (url.pathname === "/revoke") {
        // Google takes a form POST with the token in it.
        const type = new Headers(init.headers).get("content-type") ?? "";
        if (init.method !== "POST" || !type.startsWith("application/x-www-form-urlencoded")) {
          return Response.json({ error: "invalid_request" }, { status: 400 });
        }
        google.revokes.push(Object.fromEntries(form));
        if (!scopes.has(form.get("token") ?? "") && !google.live.has(form.get("token") ?? "")) {
          return Response.json({ error: "invalid_token" }, { status: 400 });
        }
        return Response.json({}, { status: google.revokeStatus });
      }
      if (url.pathname === "/token") {
        if (google.hang) {
          await new Promise((_, reject) => {
            init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          });
        }
        if (google.secret !== null && form.get("client_secret") !== google.secret) {
          return Response.json({ error: "invalid_client" }, { status: 401 });
        }
        const refresh = form.get("grant_type") === "refresh_token";
        const grant = refresh ? undefined : codes.get(form.get("code") ?? "");
        // A code works once, for the client and redirect it was made for.
        codes.delete(form.get("code") ?? "");
        const hash = createHash("sha256").update(form.get("code_verifier") ?? "");
        const matches =
          grant !== undefined &&
          grant.challenge === hash.digest("base64url") &&
          grant.client === form.get("client_id") &&
          grant.redirect === form.get("redirect_uri");
        if (refresh ? !scopes.has(form.get("refresh_token") ?? "") : !matches) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        const scope = grant?.scope ?? scopes.get(form.get("refresh_token") ?? "") ?? "";
        const access = `access-${google.issued.length + 1}`;
        if (grant) scopes.set(`refresh-of-${access}`, scope);
        google.issued.push(access);
        google.live.set(access, scope);
        return Response.json({
          access_token: access,
          token_type: "Bearer",
          expires_in: 3600,
          ...(grant ? { refresh_token: `refresh-of-${access}`, scope: grant.scope } : {}),
        });
      }
      const token = new Headers(init.headers).get("authorization")?.replace("Bearer ", "") ?? "";
      const allowed = google.live.get(token);
      if (allowed === undefined) return Response.json({}, { status: 401 });
      // Drive and the calendar share a host.
      const [scope, answer] =
        url.host === "gmail.googleapis.com"
          ? ["/gmail.", gmailAnswer(url.pathname)]
          : url.pathname.startsWith("/drive/")
            ? ["/drive.", { startPageToken: "7" }]
            : ["/calendar.", { id: "me@example.com" }];
      if (!allowed.includes(scope)) return Response.json({}, { status: 403 });
      return Response.json(answer);
    }) as HttpFetch,
  };
  const codes = new Map<
    string,
    { challenge: string | null; scope: string; client: string | null; redirect: string | null }
  >();
  /** By refresh token. */
  const scopes = new Map<string, string>();
  return google;
}

async function setup(connectors: Record<string, unknown[]>, service?: HttpFetch) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const configDir = path.join(t.dir, "config");
  mkdirSync(configDir, { recursive: true });
  const workspaces = Object.entries(connectors).map(([id, list]) => ({
    id,
    name: id,
    type: "side-project",
    path: path.join(t.dir, id),
    connectors: list,
  }));
  writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ workspaces }));
  const keychain = new FakeKeychain();
  const google = fakeGoogle();
  const errors: string[] = [];
  const daemon = await Daemon.start({
    configDir,
    keychain,
    catalog: new PackCatalog([]),
    port: 0,
    os: new FakeOsAdapter(),
    connectorProviders: builtInConnectors({ fetch: service ?? google.fetch }),
    syncConnectors: false,
    onError: (e) => errors.push(String(e)),
  });
  let stopped = false;
  const stop = async () => {
    if (!stopped) await daemon.stop(0);
    stopped = true;
  };
  cleanups.push(stop);
  const call = async (method: string, urlPath: string, body?: unknown) => {
    const res = await fetch(`${daemon.url}/api/workspaces/${urlPath}`, {
      method,
      headers: { authorization: `Bearer ${daemon.token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text) };
  };
  const start = async (where = "side/connectors/gcal") =>
    (await call("POST", `${where}/sign-in`)).json as { attempt: number; url: string };
  const ended = async (where = "side/connectors/gcal") => {
    for (;;) {
      const { json } = await call("GET", `${where}/sign-in`);
      if (json.sign_in.state !== "waiting") return json;
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const signedIn = async (where?: string) => {
    await google.approve((await start(where)).url);
    expect(await ended(where)).toMatchObject({ sign_in: { state: "done" } });
  };
  const names = (id = "side") => daemon.workspace(id)?.secrets.names();
  const target = { configDir, keychain, workspace: "side", connector: "gcal" };
  return { t, google, errors, daemon, stop, call, start, ended, signedIn, names, target };
}

describe("signing a connector in", () => {
  it("goes through the browser, stores the sign-in sealed, and shows no token anywhere", async () => {
    const { t, google, errors, stop, call, start, ended, names } = await setup({ side: [gcal] });
    google.secret = SECRET;
    const listed = async () => (await call("GET", "side/connectors")).json.connectors[0];
    expect(await listed()).toMatchObject({ has_secret: false, has_client_secret: false });
    const put = await call("PUT", "side/connectors/gcal/client-secret", { client_secret: SECRET });
    expect(await listed()).toMatchObject({ has_secret: true, has_client_secret: true });
    expect(put.json.sign_in).toEqual({
      attempt: 0,
      state: "none",
      detail: null,
      has_client_secret: true,
      takes_client_secret: true,
    });
    expect(google.calls).toEqual([]);
    const { url } = await start();
    const scopes = new URL(url).searchParams.get("scope")?.split(" ");
    expect(scopes).toHaveLength(2);
    expect(scopes?.every((s) => s.endsWith(".readonly"))).toBe(true);
    expect((await call("GET", "side/connectors/gcal/sign-in")).json.sign_in.state).toBe("waiting");
    expect(await google.approve(url)).toBe(200);
    const done = await ended();
    expect(done).toMatchObject({
      sign_in: { state: "done", detail: null },
      connector: { health: { status: "ok" }, effective: ["read"] },
    });
    expect(await names()).toEqual(["connector/gcal/client-secret", "connector/gcal/oauth"]);
    const audit = await call("GET", "side/audit");
    expect(audit.text).toContain("connector.client_secret_set");
    expect(audit.text).toContain("connector.sign_in_started");
    expect(audit.text).toContain("connector.signed_in");
    const list = await call("GET", "side/connectors");
    await stop();
    const files = readdirSync(path.join(t.dir, "side", ".deskos"), {
      recursive: true,
      withFileTypes: true,
    })
      .filter((f) => f.isFile())
      .map((f) => readFileSync(path.join(f.parentPath, f.name), "utf8"));
    expect(files.length).toBeGreaterThan(1);
    for (const text of [put.text, JSON.stringify(done), audit.text, list.text, ...files]) {
      for (const hidden of [SECRET, "access-1", "code-1"]) expect(text).not.toContain(hidden);
    }
    expect(errors).toEqual([]);
  });

  it("replaces a token Google refuses", async () => {
    const { google, daemon, signedIn } = await setup({ side: [gcal] });
    await signedIn();
    google.live.clear();
    const health = await daemon.workspace("side")?.connectors.checkHealth("gcal");
    expect(health?.status).toBe("ok");
    expect(google.issued).toEqual(["access-1", "access-2"]);
  });

  it("a declined or refused sign-in says why and keeps the earlier one", async () => {
    const { google, start, ended, signedIn, call, names, daemon } = await setup({ side: [gcal] });
    await signedIn();
    await google.approve((await start()).url, { error: "access_denied" });
    expect((await ended()).sign_in).toMatchObject({
      state: "failed",
      detail: "the Google sign-in was declined",
    });
    google.secret = SECRET;
    await google.approve((await start()).url);
    expect((await ended()).sign_in).toMatchObject({
      state: "failed",
      detail: "Google refused the client id or its secret",
    });
    expect((await call("GET", "side/audit")).text).toContain("connector.sign_in_failed");
    expect(await names()).toEqual(["connector/gcal/oauth"]);
    const health = await daemon.workspace("side")?.connectors.checkHealth("gcal");
    expect(health?.status).toBe("ok");
  });

  it("asks for sending only where the config turns replies on", async () => {
    const act = { capabilities: ["read", "draft", "act"], act_types: ["reply"] };
    const off = { ...gmail, id: "off" };
    const half = { ...gmail, id: "half", capabilities: act.capabilities };
    const on = { ...gmail, id: "on", ...act };
    const { google, start, signedIn, daemon } = await setup({ side: [off, half, on] });
    const w = daemon.workspace("side");
    if (!w) throw new Error("no workspace");
    const sent: string[] = [];
    for (const id of ["off", "half", "on"]) {
      const { url } = await start(`side/connectors/${id}`);
      expect(new URL(url).searchParams.get("scope")?.includes("gmail.send")).toBe(id === "on");
      await signedIn(`side/connectors/${id}`);
      const request = { type: "reply", target: "m1", params: { text: "Hi" } };
      const draft = await w.connectors.draft(id, request);
      expect(draft.preview).toContain("To: ann@example.com (Ann)");
      const pending = await w.approvals.submit({
        title: "Reply",
        summary: draft.preview,
        action: w.connectors.actionSpec(id, draft),
        requested_by: { type: "user", id: "owner" },
        source: "test",
      });
      const approval = await w.approve(pending.id);
      const before = google.calls.length;
      await w.connectors.act(approval).catch(() => {});
      sent.push(...google.calls.slice(before).map((c) => `${id} ${c.split("/").at(-1)}`));
    }
    expect(sent).toEqual(["on profile", "on m1", "on send"]);
  });

  it("wants a new sign-in once replies are turned on", async () => {
    const slots = new Map<string, string>();
    const slot = (name: string) => ({
      get: async () => slots.get(name) ?? null,
      set: async (value: string) => void slots.set(name, value),
      delete: async () => slots.delete(name),
    });
    const readonly = "https://www.googleapis.com/auth/gmail.readonly";
    await slot("oauth").set(
      JSON.stringify({
        version: 1,
        provider: "google",
        client_id: gmail.client_id,
        access_token: "a",
        refresh_token: "r",
        expires_at: null,
        scopes: [readonly],
      }),
    );
    const fetch: HttpFetch = async () => Response.json({ historyId: "1" });
    const make = builtInConnectors({ fetch }).get("google");
    const health = (more: object) =>
      make?.({ ...gmail, ...more }, { secret: slot, stateDir: "unused" }).connector.health(
        new AbortController().signal,
      );
    expect(await health({})).toEqual({ status: "ok" });
    await expect(
      health({ capabilities: ["read", "draft", "act"], act_types: ["reply"] }),
    ).rejects.toThrow(/does not allow what this connector needs: sign in again/);
  });

  it.each([
    [{ ...gmail, act_types: ["replly"] }, "act_types: can only hold reply"],
    [{ ...gcal, act_types: ["reply"] }, "act_types: must be empty for kind calendar"],
  ])("refuses the entry %j", async (entry, problem) => {
    const { call } = await setup({ side: [entry] });
    expect((await call("GET", "side/connectors")).text).toContain(problem);
  });

  it.each([
    {
      entry: gmail,
      scope: "gmail.readonly",
      effective: ["read", "draft"],
      asked: "gmail.googleapis.com/gmail/v1/users/me/profile",
    },
    {
      entry: gdocs,
      scope: "drive.readonly",
      effective: ["read"],
      asked: "www.googleapis.com/drive/v3/changes/startPageToken",
    },
  ])("signs $entry.kind in apart from the calendar, with only $scope", async (service) => {
    const { entry, scope, asked, effective } = service;
    const { google, start, ended, signedIn, call, names, daemon } = await setup({
      side: [gcal, entry],
    });
    await signedIn();
    const path = `side/connectors/${entry.id}`;
    expect((await call("POST", `${path}/check`)).json.connector.health).toEqual(
      expect.objectContaining({ status: "unauthorized", message: "not signed in to Google" }),
    );
    const { url } = await start(path);
    expect(new URL(url).searchParams.get("scope")).toBe(`https://www.googleapis.com/auth/${scope}`);
    await google.approve(url);
    expect(await ended(path)).toMatchObject({
      sign_in: { state: "done" },
      connector: { health: { status: "ok" }, effective },
    });
    expect(google.calls.at(-1)).toBe(asked);
    expect(await names()).toEqual(["connector/gcal/oauth", `connector/${entry.id}/oauth`]);
    // Neither sign-in took the place of the other.
    const health = await daemon.workspace("side")?.connectors.checkHealth("gcal");
    expect(health?.status).toBe("ok");
  });

  it("starting again ends the one before", async () => {
    const { google, start, ended, call } = await setup({ side: [gcal] });
    const first = await start();
    const second = await start();
    expect(second.attempt).toBeGreaterThan(first.attempt);
    // Its page is gone, or refuses.
    const late = await google.approve(first.url).catch(() => 0);
    expect(late).not.toBe(200);
    expect((await call("GET", "side/connectors/gcal/sign-in")).json.sign_in).toMatchObject({
      attempt: second.attempt,
      state: "waiting",
    });
    await google.approve(second.url);
    expect((await ended()).sign_in).toMatchObject({ attempt: second.attempt, state: "done" });
  });

  it("does not ask Google anything for a connector that is turned off", async () => {
    const { google, signedIn } = await setup({ side: [{ ...gcal, enabled: false }] });
    await signedIn();
    expect(google.calls).toEqual(["oauth2.googleapis.com/token"]);
  });

  it("stopping the daemon ends an open sign-in and stores nothing", async () => {
    const { google, start, stop, daemon, names } = await setup({ side: [gcal] });
    const { url } = await start();
    google.hang = true;
    await google.approve(url);
    await expect.poll(() => google.calls.length).toBe(1);
    await stop();
    expect(await names()).toEqual([]);
    expect((await daemon.workspace("side")?.signIns.status("gcal"))?.state).toBe("failed");
  });

  it("says so before the browser when the stored secrets cannot be opened", async () => {
    const { t, call, google } = await setup({ side: [gcal] });
    writeFileSync(path.join(t.dir, "side", ".deskos", "secrets.json"), "{}");
    for (const method of ["POST", "GET", "DELETE"]) {
      const res = await call(method, "side/connectors/gcal/sign-in");
      expect([res.status, res.json.error]).toEqual([409, "secrets_unavailable"]);
    }
    expect(google.calls).toEqual([]);
  });

  it("keeps the two ways to connect apart, and refuses bad bodies without quoting them", async () => {
    const { call, names } = await setup({ side: [gcal, gh] });
    const list = (await call("GET", "side/connectors")).json.connectors;
    expect(list.map((c: { id: string; auth: string }) => [c.id, c.auth])).toEqual([
      ["gcal", "sign_in"],
      ["gh", "token"],
    ]);
    for (const [method, where] of [
      ["PUT", "gcal/token"],
      ["DELETE", "gcal/token"],
      ["PUT", "gh/client-secret"],
      ["POST", "gh/sign-in"],
      ["GET", "gh/sign-in"],
      ["DELETE", "gh/sign-in"],
    ] as const) {
      const res = await call(method, `side/connectors/${where}`);
      expect([where, res.status, res.json.error]).toEqual([where, 409, "wrong_auth"]);
    }
    expect((await call("POST", "side/connectors/nope/sign-in")).status).toBe(404);
    const bad = await call("PUT", "side/connectors/gcal/client-secret", {
      client_secret: `${SECRET} ${SECRET}`,
    });
    expect(bad.status).toBe(400);
    expect(bad.text).not.toContain(SECRET);
    expect(await names()).toEqual([]);
  });

  it.each([
    ["a client id that is something else", { client_id: "abc" }, /client_id: must look like/],
    ["no client id", { client_id: undefined }, /client_id/],
    ["a client secret in the config", { client_secret: SECRET }, /client_secret/],
    [
      "a kind that is not built yet",
      { kind: "chat" },
      /^kind: must be "calendar", "email", or "docs"/,
    ],
  ])("%s turns the connector off", async (_name, change, message) => {
    const { call } = await setup({ side: [{ ...gcal, ...change }] });
    const { text, json } = await call("GET", "side/connectors");
    expect(json.connectors).toEqual([]);
    expect(json.problems[0].problem).toMatch(message);
    expect(text).not.toContain(SECRET);
  });
});

describe("what a connector brought in", () => {
  it("goes with a new sign-in, which can be another account's, and with signing out", async () => {
    const { daemon, signedIn, call, errors } = await setup({ side: [gcal, gmail] });
    const items = daemon.workspace("side")?.synced;
    const keep = async () => {
      const item = { source_id: "event:a", kind: "calendar.event", data: { id: "a" } };
      await items?.store("gcal", [item]);
      await items?.store("gmail", [item]);
    };
    await keep();
    await signedIn();
    expect(await items?.list("gcal")).toEqual([]);
    await keep();
    await call("DELETE", "side/connectors/gcal/sign-in");
    expect(await items?.list("gcal")).toEqual([]);
    expect(await items?.list("gmail")).toHaveLength(1);
    expect(errors).toEqual([]);
  });
});

describe("signing out", () => {
  const revoked = (calls: string[]) => calls.filter((c) => c.endsWith("/revoke")).length;

  it("wipes everything here and ends it at Google", async () => {
    const { google, call, signedIn, names } = await setup({ side: [gcal] });
    await call("PUT", "side/connectors/gcal/client-secret", { client_secret: SECRET });
    await signedIn();
    const res = await call("DELETE", "side/connectors/gcal/sign-in");
    expect(res.json).toMatchObject({
      detail: "Signed out.",
      connector: { health: { status: "unauthorized", message: "not signed in to Google" } },
    });
    expect(revoked(google.calls)).toBe(1);
    expect(await names()).toEqual([]);
    const again = await call("DELETE", "side/connectors/gcal/sign-in");
    expect(again.json.detail).toBe("There was no sign-in to remove.");
    expect(revoked(google.calls)).toBe(1);
  });

  it("does not end it at Google while a connector in any workspace shares the project", async () => {
    const { google, call, signedIn, names, daemon } = await setup({
      side: [gcal],
      other: [{ ...gcal, client_id: clientId(1, "xyz") }],
    });
    await signedIn();
    await signedIn("other/connectors/gcal");
    const { detail } = (await call("DELETE", "side/connectors/gcal/sign-in")).json;
    expect(detail).toMatch(/^Signed out here.*another connector uses the same Google project/);
    expect(detail).not.toContain("other/");
    expect(revoked(google.calls)).toBe(0);
    expect(await names()).toEqual([]);
    const health = await daemon.workspace("other")?.connectors.checkHealth("gcal");
    expect(health?.status).toBe("ok");
  });

  it("keeps mail going when the calendar on the same client id is signed out", async () => {
    const { google, call, signedIn, names, daemon } = await setup({ side: [gcal, gmail] });
    await signedIn();
    await signedIn("side/connectors/gmail");
    const { detail } = (await call("DELETE", "side/connectors/gcal/sign-in")).json;
    expect(detail).toMatch(/another connector uses the same Google project/);
    expect(revoked(google.calls)).toBe(0);
    expect(await names()).toEqual(["connector/gmail/oauth"]);
    const health = await daemon.workspace("side")?.connectors.checkHealth("gmail");
    expect(health?.status).toBe("ok");
  });

  it("ends it at Google when the last one of a project signs out", async () => {
    const { google, call, signedIn } = await setup({ side: [gcal, gmail] });
    await signedIn();
    await signedIn("side/connectors/gmail");
    await call("DELETE", "side/connectors/gcal/sign-in");
    expect(google.revokes).toEqual([]);
    const { detail } = (await call("DELETE", "side/connectors/gmail/sign-in")).json;
    expect(detail).toBe("Signed out.");
    expect(google.revokes.map((f) => Object.entries(f))).toEqual([
      [["token", "refresh-of-access-2"]],
    ]);
  });

  it("ends it when the others of the project never signed in", async () => {
    const { google, call, signedIn } = await setup({ side: [gcal, gmail] });
    await signedIn();
    const { detail } = (await call("DELETE", "side/connectors/gcal/sign-in")).json;
    expect(detail).toBe("Signed out.");
    expect(google.revokes.map((f) => Object.entries(f))).toEqual([
      [["token", "refresh-of-access-1"]],
    ]);
  });

  it("ends it when the others are in another project", async () => {
    const { google, call, signedIn } = await setup({
      side: [gcal],
      other: [{ ...gcal, client_id: clientId(2) }],
    });
    await signedIn();
    await call("DELETE", "side/connectors/gcal/sign-in");
    expect(revoked(google.calls)).toBe(1);
  });

  it("is gone here even when Google does not answer well", async () => {
    const { google, call, signedIn, names } = await setup({ side: [gcal] });
    await signedIn();
    google.revokeStatus = 500;
    const { detail } = (await call("DELETE", "side/connectors/gcal/sign-in")).json;
    expect(detail).toMatch(/Google did not confirm/);
    expect(await names()).toEqual([]);
  });

  it("ends a sign-in that is still open", async () => {
    const { google, call, start } = await setup({ side: [gcal] });
    const { url } = await start();
    await call("DELETE", "side/connectors/gcal/sign-in");
    expect((await call("GET", "side/connectors/gcal/sign-in")).json.sign_in.state).toBe("none");
    expect(await google.approve(url).catch(() => 0)).toBe(0);
    expect(google.calls).toEqual([]);
  });
});

describe("the connect command with a sign-in", () => {
  it("stores the client secret, shows the page, and waits for the end", async () => {
    const { google, target, names } = await setup({ side: [gcal] });
    google.secret = SECRET;
    expect(await howToConnect(target)).toEqual({ auth: "sign_in", asksForSecret: true });
    const line = await signInConnector({
      ...target,
      clientSecret: SECRET,
      show: (url) => void google.approve(url),
      pollMs: 5,
    });
    expect(line).toBe("Signed in. Connector status: ok");
    expect(await howToConnect(target)).toEqual({ auth: "sign_in", asksForSecret: false });
    expect(await signOutConnector(target)).toBe("Signed out.");
    expect(await names()).toEqual([]);
  });

  it("fails with the reason, also when another sign-in took over", async () => {
    const { google, target, start } = await setup({ side: [gcal] });
    const run = (show: (url: string) => void) =>
      signInConnector({ ...target, clientSecret: null, show, pollMs: 5 });
    await expect(
      run((url) => void google.approve(url, { error: "access_denied" })),
    ).rejects.toThrow("the Google sign-in was declined");
    let newer: Promise<unknown> | undefined;
    const taken = run(() => {
      newer = start();
    });
    await expect(taken).rejects.toThrow(/replaced by a newer one/);
    await newer;
  });

  it("tells token connectors, broken ones, and unknown ones apart", async () => {
    const { target } = await setup({ side: [gh, { ...gcal, id: "bad", client_id: "x" }] });
    expect(await howToConnect({ ...target, connector: "gh" })).toEqual({ auth: "token" });
    await expect(howToConnect({ ...target, connector: "bad" })).rejects.toThrow(
      /connector bad is off: client_id/,
    );
    await expect(howToConnect(target)).rejects.toThrow("no connector gcal in workspace side");
    await expect(howToConnect({ ...target, workspace: "nope" })).rejects.toThrow(
      "unknown_workspace",
    );
    await expect(connect({ ...target, connector: "bad", token: "x" })).rejects.toThrow(
      "unknown_connector",
    );
  });
});

describe("Microsoft", () => {
  const MS_CLIENT = "00000000-1111-2222-3333-444444444444";
  const about = { provider: "microsoft", client_id: MS_CLIENT };
  const outlook = { id: "outlook", kind: "email", ...about };
  const ocal = { id: "ocal", kind: "calendar", ...about };

  /** Microsoft's token endpoint and the two addresses `health` asks. */
  function fakeMicrosoft() {
    const live = new Map<string, string>();
    const calls: string[] = [];
    const forms: URLSearchParams[] = [];
    const fetchIt: HttpFetch = async (href, init) => {
      const url = new URL(href);
      calls.push(url.host + url.pathname);
      if (url.host === "login.microsoftonline.com") {
        const form = new URLSearchParams(String(init.body));
        forms.push(form);
        // The code is the scopes that were asked for.
        const scope = form.get("code") ?? "";
        const access = `access-${forms.length}`;
        live.set(access, scope);
        return Response.json({
          access_token: access,
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: `refresh-of-${access}`,
          scope: scope.replaceAll(/\S+/g, "https://graph.microsoft.com/$&"),
        });
      }
      const token = new Headers(init.headers).get("authorization")?.replace("Bearer ", "") ?? "";
      const last = url.pathname.split("/").at(-1);
      const needed =
        last === "calendar" ? "Calendars.Read" : last === "sendMail" ? "Mail.Send" : "Mail.Read";
      if (!live.get(token)?.split(" ").includes(needed)) return Response.json({}, { status: 403 });
      if (last === "sendMail") return new Response(null, { status: 202 });
      return Response.json({ id: "it", from: { emailAddress: { address: "ann@example.com" } } });
    };
    /** The owner allows it. By number: a machine may look up "localhost" as ::1 first. */
    const approve = async (address: string) => {
      const q = new URL(address).searchParams;
      const { host, port } = new URL(q.get("redirect_uri") ?? "");
      const code = (q.get("scope") ?? "").replace(" offline_access", "");
      const back = `/?${new URLSearchParams({ code, state: q.get("state") ?? "" })}`;
      await new Promise<void>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port, path: back, headers: { host } }, (res) => {
          res.resume();
          res.on("end", resolve);
        });
        req.on("error", reject);
        req.end();
      });
    };
    return { calls, forms, fetch: fetchIt, approve };
  }

  it.each([
    { entry: outlook, scope: "Mail.Read", asked: "/v1.0/me/mailFolders/inbox" },
    { entry: ocal, scope: "Calendars.Read", asked: "/v1.0/me/calendar" },
  ])("signs $entry.kind in with only $scope and no client secret", async (service) => {
    const { entry, scope, asked } = service;
    const ms = fakeMicrosoft();
    const { target, names, errors } = await setup({ side: [entry] }, ms.fetch);
    const mine = { ...target, connector: entry.id };
    // So the command does not ask for one.
    expect(await howToConnect(mine)).toEqual({ auth: "sign_in", asksForSecret: false });
    let page = "";
    const line = await signInConnector({
      ...mine,
      clientSecret: null,
      show: (url) => {
        page = url;
        void ms.approve(url);
      },
      pollMs: 5,
    });
    expect(line).toBe("Signed in. Connector status: ok");
    expect(new URL(page).pathname).toBe("/common/oauth2/v2.0/authorize");
    expect(new URL(page).searchParams.get("scope")).toBe(`${scope} offline_access`);
    expect(ms.forms[0]?.has("client_secret")).toBe(false);
    expect(ms.calls).toEqual([
      "login.microsoftonline.com/common/oauth2/v2.0/token",
      `graph.microsoft.com${asked}`,
    ]);
    expect(await names()).toEqual([`connector/${entry.id}/oauth`]);
    expect(errors).toEqual([]);
  });

  it("asks for sending, and sends, only where the config turns replies on", async () => {
    const ms = fakeMicrosoft();
    const capabilities = ["read", "draft", "act"];
    const half = { ...outlook, id: "half", capabilities };
    const on = { ...outlook, id: "on", capabilities, act_types: ["reply"] };
    const { start, ended, daemon } = await setup({ side: [half, on] }, ms.fetch);
    const w = daemon.workspace("side");
    if (!w) throw new Error("no workspace");
    const sent: string[] = [];
    for (const id of ["half", "on"]) {
      const { url } = await start(`side/connectors/${id}`);
      expect(new URL(url).searchParams.get("scope")?.includes("Mail.Send")).toBe(id === "on");
      await ms.approve(url);
      expect(await ended(`side/connectors/${id}`)).toMatchObject({ sign_in: { state: "done" } });
      const request = { type: "reply", target: "m1", params: { text: "Hi" } };
      const draft = await w.connectors.draft(id, request);
      expect(draft.preview).toContain("To: ann@example.com");
      const pending = await w.approvals.submit({
        title: "Reply",
        summary: draft.preview,
        action: w.connectors.actionSpec(id, draft),
        requested_by: { type: "user", id: "owner" },
        source: "test",
      });
      const approval = await w.approve(pending.id);
      const before = ms.calls.length;
      await w.connectors.act(approval).catch(() => {});
      sent.push(...ms.calls.slice(before).map((c) => `${id} ${c.split("/").at(-1)}`));
    }
    expect(sent).toEqual(["on m1", "on sendMail"]);
  });

  it("signs in at the tenant from the config", async () => {
    const ms = fakeMicrosoft();
    const tenant = "example.onmicrosoft.com";
    const { start } = await setup({ side: [{ ...outlook, tenant }] }, ms.fetch);
    const { url } = await start("side/connectors/outlook");
    expect(url).toMatch(/^https:\/\/login\.microsoftonline\.com\/example\.onmicrosoft\.com\//);
  });

  it("refuses a client secret and keeps nothing of it", async () => {
    const { call, names } = await setup({ side: [outlook] }, fakeMicrosoft().fetch);
    const res = await call("PUT", "side/connectors/outlook/client-secret", {
      client_secret: SECRET,
    });
    expect([res.status, res.json.error]).toEqual([409, "no_client_secret"]);
    expect(res.text).not.toContain(SECRET);
    expect(await names()).toEqual([]);
  });

  it("signs out here only, says so, and leaves the other connector signed in", async () => {
    const ms = fakeMicrosoft();
    const { call, start, ended, names, target, daemon } = await setup(
      { side: [outlook, ocal] },
      ms.fetch,
    );
    for (const id of ["outlook", "ocal"]) {
      await ms.approve((await start(`side/connectors/${id}`)).url);
      expect(await ended(`side/connectors/${id}`)).toMatchObject({ sign_in: { state: "done" } });
    }
    const before = ms.calls.length;
    const mine = { ...target, connector: "outlook" };
    expect(await signOutConnector(mine)).toBe(
      "Signed out here. DeskOS stays listed in your Microsoft account until you remove it there.",
    );
    expect(ms.calls).toHaveLength(before);
    expect(await names()).toEqual(["connector/ocal/oauth"]);
    const { health } = (await call("POST", "side/connectors/outlook/check")).json.connector;
    expect(health).toMatchObject({
      status: "unauthorized",
      message: "not signed in to Microsoft",
    });
    const other = await daemon.workspace("side")?.connectors.checkHealth("ocal");
    expect(other?.status).toBe("ok");
    expect(await signOutConnector(mine)).toBe("There was no sign-in to remove.");
  });

  it.each([
    ["a client id that is something else", { client_id: "abc" }, /^client_id: must be the App/],
    ["a client secret in the config", { client_secret: SECRET }, /client_secret/],
    ["a tenant that is an address", { tenant: "https://example.com/x" }, /^tenant: must be/],
    ["an unknown act", { act_types: ["replly"] }, /^act_types: can only hold reply/],
    [
      "an act for the calendar",
      { kind: "calendar", act_types: ["reply"] },
      /^act_types: must be empty for kind calendar/,
    ],
    ["a kind Microsoft has not", { kind: "docs" }, /^kind: must be "calendar" or "email"/],
  ])("%s turns the connector off", async (_name, change, message) => {
    const { call } = await setup({ side: [{ ...outlook, ...change }] }, fakeMicrosoft().fetch);
    const { text, json } = await call("GET", "side/connectors");
    expect(json.connectors).toEqual([]);
    expect(json.problems[0].problem).toMatch(message);
    expect(text).not.toContain(SECRET);
  });
});
