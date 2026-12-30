import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { HttpFetch } from "@deskos/connector-github";
import { CHAT_APPROVAL_SOURCE, definePack, PackCatalog, panelPoint } from "@deskos/core";
import { FakeOsAdapter } from "@deskos/os-fake";
import { FakeClock, FakeKeychain, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkConnector,
  connect,
  howToConnect,
  readSecret,
  readServerValues,
  type SecretInput,
  setServerValues,
} from "./connect.ts";
import { type BuiltInConnectorOptions, builtInConnectors } from "./connectors.ts";
import { Daemon } from "./daemon.ts";
import { OWNER } from "./workspace-runtime.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** Built at runtime so scanners never see a literal. */
const fakeToken = (name: string) => ["fake", name, "value"].join("-");
const GOOD = [fakeToken("one"), fakeToken("two")];

const board = definePack({
  manifest: { id: "board", version: "1.0.0", name: "Board", optional: ["vcs"] },
  features: [
    {
      id: "pulls",
      needs: [{ connector: "vcs", capability: "read" }],
      register(ctx) {
        ctx.contribute(panelPoint, "pulls", { title: "Pulls", component: "core.text" });
      },
    },
  ],
});

/** An empty GitHub that knows the tokens in GOOD. */
function fakeGitHub() {
  const calls: { path: string; token: string }[] = [];
  const fetch: HttpFetch = async (href, init) => {
    const url = new URL(href);
    const header = new Headers(init.headers).get("authorization") ?? "";
    const token = header.replace("Bearer ", "");
    const query = url.pathname === "/graphql" ? JSON.parse(String(init.body)).variables : null;
    // A query names its repository in its variables: noted as REST would have it.
    calls.push({
      path: query ? `/repos/${query.owner}/${query.name}/graphql` : url.pathname,
      token,
    });
    if (!GOOD.includes(token)) return new Response("{}", { status: 401 });
    if (query) {
      const none = { nodes: [] };
      return Response.json({ data: { repository: { open: none, closed: none } } });
    }
    if (url.pathname === "/user") return Response.json({ login: "octo", id: 1 });
    return Response.json(url.pathname.endsWith("/actions/runs") ? { workflow_runs: [] } : []);
  };
  return { calls, fetch };
}

const gh = { id: "gh", kind: "vcs", provider: "github", repositories: ["octo/garden"] };

async function setup(
  connectors: Record<string, unknown[]>,
  network?: BuiltInConnectorOptions,
  syncConnectors = false,
) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const configDir = path.join(t.dir, "config");
  mkdirSync(configDir, { recursive: true });
  const workspaces = Object.entries(connectors).map(([id, list]) => ({
    id,
    name: id,
    type: "side-project",
    path: path.join(t.dir, id),
    packs: ["board"],
    connectors: list,
  }));
  writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ workspaces }));
  const keychain = new FakeKeychain();
  const github = fakeGitHub();
  const errors: string[] = [];
  const daemon = await Daemon.start({
    configDir,
    keychain,
    catalog: new PackCatalog([board]),
    port: 0,
    os: new FakeOsAdapter(),
    connectorProviders: builtInConnectors(network ?? { fetch: github.fetch }),
    syncConnectors,
    onError: (e) => errors.push(String(e)),
  });
  let stopped = false;
  const stop = async () => {
    if (!stopped) await daemon.stop(0);
    stopped = true;
  };
  cleanups.push(stop);
  const workspace = (id: string) => {
    const w = daemon.workspace(id);
    if (!w) throw new Error(`${id} did not open`);
    return w;
  };
  const call = async (method: string, urlPath: string, body?: string) => {
    const res = await fetch(`${daemon.url}/api/workspaces/${urlPath}`, {
      method,
      headers: { authorization: `Bearer ${daemon.token}` },
      ...(body === undefined ? {} : { body }),
    });
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text) };
  };
  return { t, configDir, keychain, github, errors, daemon, stop, workspace, call };
}

describe("syncs in the API", () => {
  it("shows where a sync stands and starts one, and the audit log can leave them out", async () => {
    const off = { ...gh, id: "old", enabled: false };
    const s = await setup({ side: [gh, off] }, undefined, true);
    const w = s.workspace("side");
    await w.scheduler.idle();
    const list = async () => (await s.call("GET", "side/connectors")).json.connectors;
    expect(await list()).toMatchObject([
      {
        label: "GitHub",
        sync: { every_minutes: 10, last_ok_at: null, error: { kind: "unauthorized" }, items: 0 },
      },
      { label: "GitHub", sync: { every_minutes: null, error: null } },
    ]);

    await w.setConnectorToken("gh", GOOD[0] ?? "", OWNER);
    await w.scheduler.idle();
    const before = s.github.calls.length;
    expect(await s.call("POST", "side/connectors/gh/sync")).toMatchObject({ status: 202 });
    await w.scheduler.idle();
    expect(s.github.calls.length).toBeGreaterThan(before);
    const [first] = await list();
    expect(first.sync).toMatchObject({ error: null, running: false });
    expect(first.sync.last_ok_at).toEqual(expect.any(String));
    // Where the source was read up to stays in the daemon.
    expect(first.sync).not.toHaveProperty("cursor");

    const refused = async (id: string) => {
      const { status, json } = await s.call("POST", `side/connectors/${id}/sync`);
      return [status, json.error];
    };
    expect(await refused("nope")).toEqual([404, "unknown_connector"]);
    expect(await refused("old")).toEqual([409, "not_read"]);
    await w.pause();
    expect(await refused("gh")).toEqual([409, "paused"]);

    const actions = async (query: string) =>
      (await s.call("GET", `side/audit${query}`)).json.entries.map(
        (e: { action: string }) => e.action,
      );
    expect(await actions("")).toContain("connector.read");
    const quiet = await actions("?syncs=0");
    expect(quiet).toContain("connector.token_set");
    expect(quiet).not.toContain("connector.read");
    expect((await s.call("GET", "side/audit?syncs=no")).status).toBe(400);
  });
});

describe("connectors from config", () => {
  it("sets one up without calling its source, and packs see it", async () => {
    const { workspace, call, github, errors } = await setup({ side: [gh] });
    expect((await call("GET", "side/connectors")).json).toMatchObject({
      connectors: [{ id: "gh", kind: "vcs", provider: "github", health: { status: "unknown" } }],
      problems: [],
    });
    expect(workspace("side").connectors.get("gh")?.effective).toEqual(["read", "draft"]);
    expect(workspace("side").packs.contributions(panelPoint)).toHaveLength(1);
    expect(github.calls).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("passes the enabled tiers on", async () => {
    const { workspace } = await setup({ side: [{ ...gh, capabilities: [] }] });
    expect(workspace("side").connectors.get("gh")?.effective).toEqual([]);
    await expect(workspace("side").connectors.read("gh", null)).rejects.toMatchObject({
      code: "disabled",
    });
  });

  it("writes only where the config turns an action on", async () => {
    const on = { capabilities: ["read", "draft", "act"], act_types: ["comment"] };
    const { workspace, call, github } = await setup({
      off: [gh],
      half: [{ ...gh, capabilities: on.capabilities }],
      on: [{ ...gh, ...on }],
    });
    const posted: string[] = [];
    for (const id of ["off", "half", "on"]) {
      await call("PUT", `${id}/connectors/gh/token`, JSON.stringify({ token: GOOD[0] }));
      const w = workspace(id);
      const draft = await w.connectors.draft("gh", {
        type: "comment",
        target: "octo/garden#3",
        params: { text: "Hi" },
      });
      const pending = await w.approvals.submit({
        title: "Comment",
        summary: draft.preview,
        action: w.connectors.actionSpec("gh", draft),
        requested_by: { type: "user", id: "owner" },
        source: "test",
      });
      const approval = await w.approve(pending.id);
      const before = github.calls.length;
      await w.connectors.act(approval).catch(() => {});
      posted.push(...github.calls.slice(before).map((c) => `${id} ${c.path}`));
    }
    expect(posted).toEqual(["on /repos/octo/garden/issues/3/comments"]);
  });

  it("keeps a reply waiting while posting is off, and shows one that did not clearly go through", async () => {
    const s = await setup({
      off: [gh],
      on: [{ ...gh, capabilities: ["read", "draft", "act"], act_types: ["comment"] }],
    });
    const ids: Record<string, string> = {};
    for (const id of ["off", "on"]) {
      await s.call("PUT", `${id}/connectors/gh/token`, JSON.stringify({ token: GOOD[0] }));
      const w = s.workspace(id);
      const pending = await w.approvals.submit({
        title: "Reply to the garden",
        summary: "Hi",
        action: { type: "comment", target: "gh:octo/garden#3", params: { text: "Hi" } },
        requested_by: { type: "user", id: "owner" },
        source: CHAT_APPROVAL_SOURCE,
      });
      ids[id] = pending.id;
    }
    // A restart picks up what waits in the inbox.
    await s.stop();
    const daemon = await Daemon.start({
      configDir: s.configDir,
      keychain: s.keychain,
      catalog: new PackCatalog([board]),
      port: 0,
      os: new FakeOsAdapter(),
      connectorProviders: builtInConnectors({ fetch: s.github.fetch }),
      syncConnectors: false,
      onError: () => {},
    });
    cleanups.push(() => daemon.stop(0));
    const call = async (method: string, urlPath: string) => {
      const res = await fetch(`${daemon.url}/api/workspaces/${urlPath}`, {
        method,
        headers: { authorization: `Bearer ${daemon.token}` },
      });
      return { status: res.status, json: JSON.parse(await res.text()) };
    };
    const before = s.github.calls.length;
    const refused = await call("POST", `off/approvals/${ids.off}/approve`);
    expect(refused).toMatchObject({
      status: 409,
      json: { error: "blocked", detail: expect.stringMatching(/turned off/) },
    });
    expect((await call("GET", "off/approvals")).json).toMatchObject({
      pending: [{ id: ids.off, blocked: refused.json.detail }],
      unsent: [],
    });
    expect(s.github.calls).toHaveLength(before);

    expect((await call("GET", "on/approvals")).json.pending).toMatchObject([{ blocked: null }]);
    expect((await call("POST", `on/approvals/${ids.on}/approve`)).status).toBe(200);
    // The scripted GitHub answers 200, not 201: nobody can say whether it was posted.
    await expect
      .poll(async () => (await call("GET", "on/approvals")).json, { timeout: 10_000 })
      .toMatchObject({ pending: [], unsent: [{ id: ids.on, state: "uncertain", summary: "Hi" }] });
    expect((await call("DELETE", `off/approvals/unsent/${ids.on}`)).status).toBe(404);
    expect((await call("DELETE", `on/approvals/unsent/${ids.on}`)).status).toBe(200);
    expect((await call("DELETE", `on/approvals/unsent/${ids.on}`)).status).toBe(404);
    expect((await call("GET", "on/approvals")).json).toEqual({ pending: [], unsent: [] });
  });

  it.each([
    ["an unknown provider", { provider: "gitplace" }, /unknown provider "gitplace"/],
    ["the wrong kind", { kind: "email" }, /kind must be "vcs"/],
    ["a bad repository name", { repositories: ["../user"] }, /repositories\.0: .*owner\/name/],
    ["no repositories", { repositories: undefined }, /repositories/],
    ["an unknown action type", { act_types: ["coment"] }, /act_types\.0/],
    ["an unknown tier", { capabilities: ["write"] }, /capabilities\.0/],
  ])("%s turns off that connector only", async (_name, change, message) => {
    const { workspace, call, errors } = await setup({
      side: [{ ...gh, id: "bad", ...change }, gh],
    });
    expect(
      workspace("side")
        .connectors.list()
        .map((c) => c.id),
    ).toEqual(["gh"]);
    const { problems } = (await call("GET", "side/connectors")).json;
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ id: "bad", problem: expect.stringMatching(message) });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/workspace side: connector bad is off/);
  });

  it("refuses a token in the config without repeating it", async () => {
    const token = fakeToken("config");
    const { workspace, call, errors } = await setup({ side: [{ ...gh, token }] });
    expect(workspace("side").connectors.list()).toEqual([]);
    const { text } = await call("GET", "side/connectors");
    expect(text).toContain("token");
    expect(text + errors.join()).not.toContain(token);
  });
});

describe("connector tokens", () => {
  it("stores one sealed, uses it at once, and shows it nowhere", async () => {
    const { t, workspace, call, errors, stop } = await setup({ side: [gh] });
    const token = GOOD[0] as string;
    const put = await call("PUT", "side/connectors/gh/token", JSON.stringify({ token }));
    expect(put.status).toBe(200);
    expect(put.json.connector.health.status).toBe("ok");
    expect((await workspace("side").connectors.read("gh", null)).items).toEqual([]);
    const audit = await call("GET", "side/audit");
    expect(audit.text).toContain("connector.token_set");
    const list = await call("GET", "side/connectors");
    await stop();
    const internal = path.join(t.dir, "side", ".deskos");
    const files = readdirSync(internal, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => readFileSync(path.join(f.parentPath, f.name), "utf8"));
    expect(files.length).toBeGreaterThan(1);
    for (const text of [put.text, audit.text, list.text, ...errors, ...files]) {
      expect(text).not.toContain(token);
    }
  });

  it("a refused token turns the connector off until a good one or none comes", async () => {
    const { workspace, call, github } = await setup({ side: [gh] });
    const put = (token: string) =>
      call("PUT", "side/connectors/gh/token", JSON.stringify({ token }));
    const info = () => workspace("side").connectors.get("gh");
    const hasSecret = async () =>
      (await call("GET", "side/connectors")).json.connectors[0].has_secret;
    expect(await hasSecret()).toBe(false);
    await put(fakeToken("old"));
    // Refused, but stored: there is something to remove.
    expect(await hasSecret()).toBe(true);
    expect(info()).toMatchObject({ health: { status: "unauthorized" }, effective: [] });
    await put(GOOD[1] as string);
    expect(info()).toMatchObject({ health: { status: "ok" }, effective: ["read", "draft"] });
    const before = github.calls.length;
    const removed = await call("DELETE", "side/connectors/gh/token");
    expect(removed.json.connector.health).toMatchObject({
      status: "unauthorized",
      message: "no GitHub token is set",
    });
    expect(github.calls).toHaveLength(before);
    expect(await workspace("side").secrets.names()).toEqual([]);
    expect(await hasSecret()).toBe(false);
  });

  it("does not call the source for a connector that is turned off", async () => {
    const { call, github } = await setup({ side: [{ ...gh, enabled: false }] });
    await call("PUT", "side/connectors/gh/token", JSON.stringify({ token: GOOD[0] }));
    expect(github.calls).toEqual([]);
  });

  it("answers 409 when the stored secrets cannot be opened", async () => {
    const { t, call } = await setup({ side: [gh] });
    writeFileSync(path.join(t.dir, "side", ".deskos", "secrets.json"), "{}");
    const body = JSON.stringify({ token: GOOD[0] });
    expect((await call("PUT", "side/connectors/gh/token", body)).status).toBe(409);
    expect((await call("DELETE", "side/connectors/gh/token")).status).toBe(409);
    const list = await call("GET", "side/connectors");
    expect(list.json.connectors).toMatchObject([
      { id: "gh", has_secret: false, has_client_secret: null, values: null },
    ]);
  });

  it("refuses bad bodies without quoting them, and unknown connectors", async () => {
    const { workspace, call, errors } = await setup({ side: [gh] });
    const token = fakeToken("bad");
    for (const body of [
      token,
      JSON.stringify({ [token]: "x" }),
      JSON.stringify({ token, [token]: 1 }),
      JSON.stringify({ token: `${token} ${token}` }),
      JSON.stringify({ token: "" }),
    ]) {
      const res = await call("PUT", "side/connectors/gh/token", body);
      expect(res.status).toBe(400);
      expect(res.text).not.toContain(token);
    }
    for (const method of ["PUT", "DELETE"]) {
      const res = await call(
        method,
        "side/connectors/other/token",
        method === "PUT" ? "{}" : undefined,
      );
      expect(res.status).toBe(404);
    }
    expect(await workspace("side").secrets.names()).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("two workspaces with the same connector id keep tokens and repositories apart", async () => {
    const { workspace, call, github } = await setup({
      job: [{ ...gh, repositories: ["work/app"] }],
      side: [gh],
    });
    await call("PUT", "job/connectors/gh/token", JSON.stringify({ token: GOOD[0] }));
    await expect(workspace("side").connectors.read("gh", null)).rejects.toMatchObject({
      status: "unauthorized",
    });
    await call("PUT", "side/connectors/gh/token", JSON.stringify({ token: GOOD[1] }));
    await workspace("job").connectors.read("gh", null);
    await workspace("side").connectors.read("gh", null);
    const used = (token: string | undefined) =>
      new Set(
        github.calls
          .filter((c) => c.token === token && c.path !== "/user")
          .map((c) => c.path.split("/").slice(2, 4).join("/")),
      );
    expect([...used(GOOD[0])]).toEqual(["work/app"]);
    expect([...used(GOOD[1])]).toEqual(["octo/garden"]);
    await call("DELETE", "job/connectors/gh/token");
    expect(await workspace("side").secrets.names()).toEqual(["connector/gh/token"]);
  });
});

describe("the connect command", () => {
  it("stores and removes a token through the running daemon", async () => {
    const { configDir, keychain, workspace } = await setup({ side: [gh] });
    const opts = { configDir, keychain, workspace: "side", connector: "gh" };
    expect(await connect({ ...opts, token: GOOD[0] as string })).toBe(
      "Token stored. Connector status: ok",
    );
    expect(await connect({ ...opts, token: fakeToken("old") })).toMatch(/unauthorized/);
    expect(await connect({ ...opts, token: null })).toBe("Token removed.");
    expect(await workspace("side").secrets.names()).toEqual([]);
    await expect(connect({ ...opts, connector: "nope", token: null })).rejects.toThrow(
      "unknown_connector",
    );
  });

  it("sends nothing when the daemon that wrote daemon.json is gone, or has no key", async () => {
    const { configDir, keychain, github } = await setup({ side: [gh] });
    const opts = { configDir, keychain, workspace: "side", connector: "gh", token: GOOD[0] ?? "" };
    await expect(connect({ ...opts, keychain: new FakeKeychain() })).rejects.toThrow(
      /no DeskOS key/,
    );
    const file = path.join(configDir, "daemon.json");
    const running = JSON.parse(readFileSync(file, "utf8"));
    // Above every system's highest pid.
    writeFileSync(file, JSON.stringify({ ...running, pid: 2 ** 31 - 1 }));
    await expect(connect(opts)).rejects.toThrow(/not running/);
    expect(github.calls).toEqual([]);
  });

  it("says when the connector is turned off in config", async () => {
    const { configDir, keychain } = await setup({ side: [{ ...gh, enabled: false }] });
    const opts = { configDir, keychain, workspace: "side", connector: "gh" };
    expect(await connect({ ...opts, token: GOOD[0] ?? "" })).toMatch(/turned off in config/);
  });

  it("says so when DeskOS is not running", async () => {
    const { configDir, keychain, stop } = await setup({ side: [gh] });
    await stop();
    await expect(
      connect({ configDir, keychain, workspace: "side", connector: "gh", token: "x" }),
    ).rejects.toThrow(/not running/);
  });
});

describe("calendar feeds and files", () => {
  const feed = { id: "cal", kind: "calendar", provider: "ics" };
  /** Built at runtime so scanners never see a literal. */
  const secretPart = ["private", "abc123"].join("-");
  const address = `webcal://cal.example.com/${secretPart}/basic.ics`;

  function calendar(...titles: string[]): string {
    const day = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10).replaceAll("-", "");
    const events = titles.flatMap((title) => [
      "BEGIN:VEVENT",
      `UID:${title}`,
      `DTSTART:${day}T120000Z`,
      `SUMMARY:${title}`,
      "END:VEVENT",
    ]);
    const lines = ["BEGIN:VCALENDAR", ...events, "END:VCALENDAR", ""];
    return lines.join(String.fromCharCode(13, 10));
  }

  /** One calendar server. `ip` is where its name leads. */
  function server(ip = "93.184.216.34") {
    const asked: string[] = [];
    const network: BuiltInConnectorOptions = {
      fetch: async (url) => {
        asked.push(url);
        return url.includes(secretPart)
          ? new Response(calendar("Dentist"))
          : new Response("", { status: 404 });
      },
      resolve: async () => [ip],
    };
    return { asked, network };
  }

  function calendarFile(text: string): string {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const file = path.join(t.dir, "calendar.ics");
    writeFileSync(file, text);
    return file;
  }

  const titles = (page: { items: { data: unknown }[] }) =>
    page.items.map((i) => (i.data as { summary?: string }).summary);

  it("connects a feed by its address, which is sealed and shown nowhere", async () => {
    const { asked, network } = server();
    const s = await setup({ side: [feed] }, network);
    const target = { configDir: s.configDir, keychain: s.keychain, workspace: "side" };
    const opts = { ...target, connector: "cal" };
    expect(await howToConnect(opts)).toEqual({ auth: "address" });
    expect(await checkConnector(opts)).toMatch(/unauthorized \(no calendar address is stored\)/);
    expect(asked).toEqual([]);
    expect(await connect({ ...opts, token: address, auth: "address" })).toBe(
      "Address stored. Connector status: ok",
    );
    expect(asked).toEqual([address.replace("webcal:", "https:")]);

    const { connectors } = s.workspace("side");
    const first = await connectors.read("cal", null);
    expect(titles(first)).toEqual(["Dentist"]);
    expect((await connectors.read("cal", first.next)).items).toEqual([]);
    const internal = path.join(s.t.dir, "side", ".deskos");
    expect(readdirSync(path.join(internal, "connectors", "cal"))).toHaveLength(1);

    const list = await s.call("GET", "side/connectors");
    expect(list.json.connectors).toMatchObject([{ id: "cal", auth: "address" }]);
    const audit = await s.call("GET", "side/audit");
    expect(audit.text).toContain("connector.read");
    const files = readdirSync(internal, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => readFileSync(path.join(f.parentPath, f.name), "utf8"));
    for (const text of [list.text, audit.text, ...s.errors, ...files]) {
      expect(text).not.toContain(secretPart);
      expect(text).not.toContain("cal.example.com");
    }
    expect(await connect({ ...opts, token: null, auth: "address" })).toBe("Address removed.");
    expect(await s.workspace("side").secrets.names()).toEqual([]);
  });

  it("never asks a server on a private network", async () => {
    const { asked, network } = server("192.168.1.10");
    const { call } = await setup({ side: [feed] }, network);
    const put = await call("PUT", "side/connectors/cal/token", JSON.stringify({ token: address }));
    expect(put.json.connector.health).toMatchObject({
      status: "error",
      message: "the calendar address leads to this machine or a private network",
    });
    expect(asked).toEqual([]);
  });

  it("names the address, not a token, when what was pasted is no single word", async () => {
    const { call } = await setup({ side: [feed] }, server().network);
    const body = JSON.stringify({ token: `${address} ${address}` });
    const put = await call("PUT", "side/connectors/cal/token", body);
    expect(put.status).toBe(400);
    expect(put.json.detail).toMatch(/^address must be/);
    expect(put.text).not.toContain(secretPart);
  });

  it.each(["url", "address", "file"])("refuses an address in the config as %s", async (field) => {
    const { asked, network } = server();
    const { call, errors } = await setup({ side: [{ ...feed, [field]: address }] }, network);
    const { json, text } = await call("GET", "side/connectors");
    expect(json).toMatchObject({ connectors: [], problems: [{ id: "cal" }] });
    expect(json.problems[0].problem).toContain(field);
    expect(text + errors.join()).not.toContain("cal.example.com");
    expect(asked).toEqual([]);
  });

  it("reads a file with nothing to connect", async () => {
    const file = calendarFile(calendar("Dentist", "Gym"));
    const { asked, network } = server();
    const s = await setup({ side: [{ ...feed, file }] }, network);
    const target = { configDir: s.configDir, keychain: s.keychain, workspace: "side" };
    const opts = { ...target, connector: "cal" };
    expect(await howToConnect(opts)).toEqual({ auth: "none" });
    expect(await checkConnector(opts)).toBe("Connector status: ok");
    const { connectors } = s.workspace("side");
    const first = await connectors.read("cal", null);
    expect(titles(first).sort()).toEqual(["Dentist", "Gym"]);
    writeFileSync(file, calendar("Gym"));
    expect((await connectors.read("cal", first.next)).items).toMatchObject([
      { data: { id: "Dentist", status: "cancelled" } },
    ]);
    for (const [method, part] of [
      ["PUT", "token"],
      ["DELETE", "token"],
      ["POST", "sign-in"],
    ] as const) {
      const res = await s.call(method, `side/connectors/cal/${part}`);
      expect(res).toMatchObject({ status: 409, json: { error: "wrong_auth" } });
      expect(res.json.detail).toMatch(/needs no token/);
    }
    expect(asked).toEqual([]);
  });

  it("two workspaces with the same connector id remember their own events", async () => {
    const entry = (title: string) => [{ ...feed, file: calendarFile(calendar(title)) }];
    const { workspace } = await setup({ job: entry("Standup"), side: entry("Gym") });
    const job = await workspace("job").connectors.read("cal", null);
    const side = await workspace("side").connectors.read("cal", null);
    expect([titles(job), titles(side)]).toEqual([["Standup"], ["Gym"]]);
    // A cursor of the other workspace says nothing here: everything comes again, nothing as deleted.
    expect(titles(await workspace("side").connectors.read("cal", job.next))).toEqual(["Gym"]);
  });

  it("checks any connector, but not one that is turned off or unknown", async () => {
    const file = calendarFile("no calendar");
    const { call, github } = await setup({
      side: [{ ...feed, file }, { ...feed, id: "off", file, enabled: false }, gh],
    });
    const check = async (id: string) => {
      const res = await call("POST", `side/connectors/${id}/check`);
      return res.status === 200 ? res.json.connector.health.status : res.status;
    };
    expect(await check("cal")).toBe("error");
    expect(await check("off")).toBe("unknown");
    expect(await check("gh")).toBe("unauthorized");
    expect(await check("nope")).toBe(404);
    expect(github.calls).toEqual([]);
  });
});

describe("documents from a folder", () => {
  const papers = { id: "papers", kind: "docs", provider: "folder" };

  function folderWith(title: string): string {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    writeFileSync(path.join(t.dir, `${title}.md`), title);
    return t.dir;
  }
  const titles = (page: { items: { data: unknown }[] }) =>
    page.items.map((i) => (i.data as { title?: string }).title);

  it("reads it with nothing to connect, each workspace its own", async () => {
    const s = await setup({
      job: [{ ...papers, folder: folderWith("Roadmap") }],
      side: [{ ...papers, folder: folderWith("Recipes") }],
    });
    const opts = {
      configDir: s.configDir,
      keychain: s.keychain,
      workspace: "job",
      connector: "papers",
    };
    expect(await howToConnect(opts)).toEqual({ auth: "none" });
    expect(await checkConnector(opts)).toBe("Connector status: ok");
    const job = await s.workspace("job").connectors.read("papers", null);
    expect(titles(job)).toEqual(["Roadmap"]);
    expect((await s.workspace("job").connectors.read("papers", job.next)).items).toEqual([]);
    const side = await s.workspace("side").connectors.read("papers", job.next);
    expect(titles(side)).toEqual(["Recipes"]);
    expect((await s.call("GET", "job/audit")).text).not.toContain("Roadmap");
  });

  it.each([
    [{ folder: "papers" }, "folder: must be the full path of a folder on this machine"],
    [{}, "folder: "],
    [{ folder: path.resolve("papers"), kind: "email" }, 'kind must be "docs"'],
  ])("refuses the entry %j", async (more, problem) => {
    const { call } = await setup({ side: [{ ...papers, ...more }] });
    const { json } = await call("GET", "side/connectors");
    expect(json).toMatchObject({ connectors: [], problems: [{ id: "papers" }] });
    expect(json.problems[0].problem).toContain(problem);
  });
});

describe("mail from an import folder", () => {
  const exported = { id: "old-mail", kind: "email", provider: "mail-files" };

  it("reads it with nothing to connect", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const file = path.join(t.dir, "lunch.eml");
    writeFileSync(file, "From: sam@example.com\nSubject: Lunch\n\nNoon?\n");
    // A file that was just written may still be being copied, so it would wait.
    utimesSync(file, new Date(0), new Date(0));
    const s = await setup({ side: [{ ...exported, folder: t.dir }] });
    const opts = {
      configDir: s.configDir,
      keychain: s.keychain,
      workspace: "side",
      connector: "old-mail",
    };
    expect(await howToConnect(opts)).toEqual({ auth: "none" });
    expect(await checkConnector(opts)).toBe("Connector status: ok");
    const { connectors } = s.workspace("side");
    const page = await connectors.read("old-mail", null);
    expect(page.items).toMatchObject([
      { kind: "email.message", data: { subject: "Lunch", manual_source: true } },
    ]);
    expect((await connectors.read("old-mail", page.next)).items).toEqual([]);
    expect((await s.call("GET", "side/audit")).text).not.toMatch(/lunch/i);
  });

  it.each([
    [{ folder: "mail" }, "folder: must be the full path of a folder on this machine"],
    [{ folder: path.resolve("mail"), kind: "docs" }, 'kind must be "email"'],
  ])("refuses the entry %j", async (more, problem) => {
    const { call } = await setup({ side: [{ ...exported, ...more }] });
    const { json } = await call("GET", "side/connectors");
    expect(json).toMatchObject({ connectors: [], problems: [{ id: "old-mail" }] });
    expect(json.problems[0].problem).toContain(problem);
  });
});

describe("pasted email and chat", () => {
  const chat = { id: "talk", kind: "chat", provider: "paste" };
  const pastesPath = "side/connectors/talk/pastes";

  it("keeps what is pasted, hands it over, and forgets it", async () => {
    const s = await setup({ side: [chat], other: [chat] });
    const body = JSON.stringify({ text: "Ready for lunch?", from: "Kim", channel: "#plans" });
    const added = await s.call("POST", pastesPath, body);
    expect(added).toMatchObject({
      status: 201,
      json: { is_new: true, paste: { from: "Kim", channel: "#plans" } },
    });
    expect(await s.call("POST", pastesPath, body)).toMatchObject({
      status: 200,
      json: { is_new: false, paste: added.json.paste },
    });
    expect((await s.call("GET", pastesPath)).json).toEqual({ pastes: [added.json.paste] });
    // Each workspace has its own.
    expect((await s.call("GET", "other/connectors/talk/pastes")).json).toEqual({ pastes: [] });

    const { connectors } = s.workspace("side");
    const page = await connectors.read("talk", null);
    expect(page.items).toMatchObject([
      { kind: "chat.message", data: { text: "Ready for lunch?", manual_source: true } },
    ]);
    const one = `${pastesPath}/${added.json.paste.id}`;
    expect((await s.call("DELETE", one)).json).toEqual({ removed: true });
    expect((await s.call("DELETE", one)).status).toBe(404);
    expect((await connectors.read("talk", page.next)).items).toMatchObject([
      { data: { status: "deleted" } },
    ]);
    const audit = (await s.call("GET", "side/audit")).text;
    expect(audit.match(/connector\.paste_added/g)).toHaveLength(1);
    expect(audit.match(/connector\.paste_removed/g)).toHaveLength(1);
    expect(audit).not.toMatch(/lunch|Kim|#plans/);
  });

  it("needs nothing to connect", async () => {
    const s = await setup({ side: [chat] });
    const opts = {
      configDir: s.configDir,
      keychain: s.keychain,
      workspace: "side",
      connector: "talk",
    };
    expect(await howToConnect(opts)).toEqual({ auth: "none" });
    expect(await checkConnector(opts)).toMatch(/^Connector status: ok/);
  });

  it("refuses bad pastes and the wrong connectors", async () => {
    const { call } = await setup({ side: [chat, { ...chat, id: "off", enabled: false }, gh] });
    const text = JSON.stringify({ text: "hi" });
    const post = (id: string, body: string) => call("POST", `side/connectors/${id}/pastes`, body);
    expect(await post("talk", "{}")).toMatchObject({ status: 400 });
    expect(await post("talk", JSON.stringify({ text: " " }))).toMatchObject({
      status: 400,
      json: { error: "bad_paste", detail: "there is no text in it" },
    });
    expect(await post("off", text)).toMatchObject({ status: 409, json: { error: "disabled" } });
    expect(await post("gh", text)).toMatchObject({ status: 409, json: { error: "no_pastes" } });
    expect(await post("nope", text)).toMatchObject({ status: 404 });
  });

  it("is for email and chat only", async () => {
    const { call } = await setup({ side: [{ ...chat, kind: "calendar" }] });
    const { json } = await call("GET", "side/connectors");
    expect(json.problems[0].problem).toContain('must be "email" or "chat"');
  });
});

describe("Slack", () => {
  const entry = { id: "slack", kind: "chat", provider: "slack", channels: ["#plans"] };
  const tokenOf = (who: string) => ["xoxp", who, "value"].join("-");
  const SCOPES = ["channels", "groups", "im", "mpim"].flatMap((s) => [`${s}:read`, `${s}:history`]);

  /** A Slack where each person has one direct message and one in each of two channels. */
  function fakeSlack(scopes = [...SCOPES, "users:read"]) {
    const calls: { method: string; token: string }[] = [];
    const people = ["ANN", "BOB"];
    const ok = (body: object) =>
      Response.json({ ok: true, ...body }, { headers: { "x-oauth-scopes": scopes.join(",") } });
    const fetch: HttpFetch = async (href, init) => {
      const url = new URL(href);
      const method = url.pathname.replace("/api/", "");
      const token = (new Headers(init.headers).get("authorization") ?? "").replace("Bearer ", "");
      calls.push({ method, token });
      const who = people.find((p) => token === tokenOf(p));
      if (url.origin !== "https://slack.com" || !who) {
        return Response.json({ ok: false, error: "invalid_auth" });
      }
      if (method === "auth.test") return ok({ user_id: `U0${who}`, team_id: "T01" });
      if (method === "users.info") return ok({ user: { id: "U0SAM", name: "sam", profile: {} } });
      if (method === "users.conversations") {
        const channels = [
          { id: "C01", name: "plans" },
          { id: "C02", name: "random" },
          { id: "D01", is_im: true, user: "U0SAM" },
        ];
        return ok({ channels });
      }
      const ts = `${Math.floor(Date.now() / 1000) - 3600}.000100`;
      const text = `${who} ${url.searchParams.get("channel")}`;
      return ok({ messages: [{ type: "message", user: "U0SAM", ts, text }] });
    };
    return { calls, fetch };
  }
  const texts = (page: { items: { data: unknown }[] }) =>
    page.items.map((i) => (i.data as { text?: string }).text);

  it("connects with a pasted token and reads direct messages and the selected channels", async () => {
    const slack = fakeSlack();
    const s = await setup({ side: [entry] }, { fetch: slack.fetch });
    const target = { configDir: s.configDir, keychain: s.keychain, workspace: "side" };
    const opts = { ...target, connector: "slack" };
    expect(await howToConnect(opts)).toEqual({ auth: "token" });
    expect(await checkConnector(opts)).toMatch(/unauthorized \(not connected to Slack\)/);
    expect(slack.calls).toEqual([]);
    const token = tokenOf("ANN");
    expect(await connect({ ...opts, token })).toBe("Token stored. Connector status: ok");
    const page = await s.workspace("side").connectors.read("slack", null);
    expect(texts(page)).toEqual(["ANN C01", "ANN D01"]);
    const audit = (await s.call("GET", "side/audit")).text;
    expect(audit).toContain("connector.read");
    expect(audit + s.errors.join()).not.toMatch(/ANN C01|plans/);
    expect(audit + s.errors.join()).not.toContain(token);
    expect(await connect({ ...opts, token: null })).toBe("Token removed.");
    await expect(s.workspace("side").connectors.read("slack", page.next)).rejects.toMatchObject({
      status: "unauthorized",
    });
  });

  it("says at once what is wrong with a token, the permissions, or the channels", async () => {
    const say = async (change: object, token: string, scopes?: string[]) => {
      const { fetch } = fakeSlack(scopes);
      const s = await setup({ side: [{ ...entry, ...change }] }, { fetch });
      const target = { configDir: s.configDir, keychain: s.keychain, workspace: "side" };
      return connect({ ...target, connector: "slack", token });
    };
    expect(await say({}, tokenOf("EVE"))).toMatch(/unauthorized \(Slack refused the token/);
    expect(await say({}, ["xoxb", "1"].join("-"))).toMatch(
      /unauthorized \(this is not a user token/,
    );
    expect(await say({}, tokenOf("ANN"), SCOPES)).toMatch(/error \(.*permissions: users:read\)/);
    expect(await say({ channels: ["plan"] }, tokenOf("ANN"))).toMatch(
      /degraded \(1 selected channel not found/,
    );
    expect(await say({ channels: undefined }, tokenOf("ANN"))).toMatch(/status: ok$/);
  });

  it("sends only where the config turns messages on", async () => {
    const on = { capabilities: ["read", "draft", "act"], act_types: ["message"] };
    const slack = fakeSlack();
    const { workspace, call } = await setup(
      {
        off: [entry],
        half: [{ ...entry, capabilities: on.capabilities }],
        on: [{ ...entry, ...on }],
      },
      { fetch: slack.fetch },
    );
    const sent: string[] = [];
    for (const id of ["off", "half", "on"]) {
      await call("PUT", `${id}/connectors/slack/token`, JSON.stringify({ token: tokenOf("ANN") }));
      const w = workspace(id);
      const draft = await w.connectors.draft("slack", {
        type: "message",
        target: "D01",
        params: { text: "Hi" },
      });
      expect(draft.preview).toBe("Message in Slack to sam:\n\nHi");
      const pending = await w.approvals.submit({
        title: "Message",
        summary: draft.preview,
        action: w.connectors.actionSpec("slack", draft),
        requested_by: { type: "user", id: "owner" },
        source: "test",
      });
      const approval = await w.approve(pending.id);
      const before = slack.calls.length;
      await w.connectors.act(approval).catch(() => {});
      sent.push(...slack.calls.slice(before).map((c) => `${id} ${c.method}`));
    }
    expect(sent.filter((c) => c.includes("chat."))).toEqual(["on chat.postMessage"]);
    // Nothing is even looked up where sending is off.
    expect(sent.every((c) => c.startsWith("on "))).toBe(true);
  });

  it("goes by the clock it is given", async () => {
    const asked: string[] = [];
    const slack = fakeSlack();
    const fetch: HttpFetch = (url, init) => {
      asked.push(new URL(url).searchParams.get("oldest") ?? "");
      return slack.fetch(url, init);
    };
    const clock = new FakeClock();
    const slot = { get: async () => tokenOf("ANN"), set: async () => {}, delete: async () => {} };
    const built = builtInConnectors({ fetch }).get("slack")?.(entry, {
      secret: () => slot,
      stateDir: "",
      clock,
    });
    await built?.connector.fetchSince?.(null, new AbortController().signal);
    // 30 days back, and 7 more for new replies.
    const oldest = Math.floor(clock.now() / 1000) - 37 * 86_400;
    expect(asked.filter(Boolean)).toEqual([`${oldest}.000000`, `${oldest}.000000`]);
  });

  it("two workspaces with the same connector id keep tokens and messages apart", async () => {
    const slack = fakeSlack();
    const { workspace, call } = await setup(
      { job: [entry], side: [{ ...entry, channels: [] }] },
      { fetch: slack.fetch },
    );
    const put = (id: string, who: string) =>
      call("PUT", `${id}/connectors/slack/token`, JSON.stringify({ token: tokenOf(who) }));
    await put("job", "ANN");
    await expect(workspace("side").connectors.read("slack", null)).rejects.toMatchObject({
      status: "unauthorized",
    });
    await put("side", "BOB");
    const read = async (id: string) => texts(await workspace(id).connectors.read("slack", null));
    expect([await read("job"), await read("side")]).toEqual([["ANN C01", "ANN D01"], ["BOB D01"]]);
  });

  it.each([
    [{ channels: ["my plans"] }, "channels.0: must be a channel's name or id, without spaces"],
    [{ channels: ["#"] }, "channels.0: "],
    [{ channels: "#plans" }, "channels: "],
    [{ channels: Array.from({ length: 51 }, (_, i) => `c${i}`) }, "channels: "],
    [{ kind: "email" }, 'kind must be "chat"'],
    [{ act_types: ["mesage"] }, "act_types.0"],
    [{ token: "pasted-here" }, "token"],
  ])("refuses the entry %j", async (more, problem) => {
    const { call } = await setup({ side: [{ ...entry, ...more }] }, { fetch: fakeSlack().fetch });
    const { json, text } = await call("GET", "side/connectors");
    expect(json).toMatchObject({ connectors: [], problems: [{ id: "slack" }] });
    expect(json.problems[0].problem).toContain(problem);
    expect(text).not.toContain("pasted-here");
  });
});

/**
 * A real MCP server for these tests. Its one resource holds its arguments,
 * the variables that start with TEST_, and its folder. It writes its pid to
 * the file it is given, and goes on after its input ended when told to.
 */
const SERVER = `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [pidFile, ...rest] = process.argv.slice(2);
writeFileSync(pidFile, String(process.pid));
if (rest.includes("deaf")) setInterval(() => {}, 1000);
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(TEST_|OTHER_)/.test(k)));
const about = JSON.stringify({ rest, env, cwd: process.cwd() });
const results = {
  initialize: { protocolVersion: "2025-11-25", capabilities: { resources: {}, tools: {} } },
  "resources/list": { resources: [{ uri: "test:about", name: "About" }] },
  "resources/read": { contents: [{ uri: "test:about", text: about }] },
  "tools/list": { tools: [{ name: "echo", inputSchema: { type: "object" } }] },
};
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === "tools/call"
    ? { content: [{ type: "text", text: JSON.stringify(params.arguments) }] }
    : results[method];
  const answer = result ? { result } : { error: { code: -32601, message: "no" } };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, ...answer }));
});
`;

describe("MCP servers", () => {
  function server(...rest: string[]) {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const file = path.join(t.dir, "server.mjs");
    writeFileSync(file, SERVER);
    const pidFile = path.join(t.dir, "pid");
    const entry = {
      id: "wiki",
      kind: "docs",
      provider: "mcp",
      command: process.execPath,
      args: [file, pidFile, ...rest],
    };
    const pid = () => Number(readFileSync(pidFile, "utf8"));
    return { entry, pid, wasStarted: () => existsSync(pidFile) };
  }
  const isRunning = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  type Items = { items: readonly { data: unknown }[] };
  const documents = ({ items }: Items) =>
    items.map((i) => i.data as { title: string; text: string });
  const target = (s: Awaited<ReturnType<typeof setup>>, workspace = "side") => ({
    configDir: s.configDir,
    keychain: s.keychain,
    workspace,
    connector: "wiki",
  });
  const SECRET = fakeToken("wiki");

  it("runs what the config names, when it is asked, and hands over what it has", async () => {
    const { entry, pid, wasStarted } = server("--flag");
    const tools = [{ tool: "echo", args: { of: "me" }, title: "My issues" }];
    const s = await setup({ side: [{ ...entry, tools }] });
    expect(wasStarted()).toBe(false);
    expect(await howToConnect(target(s))).toEqual({ auth: "none" });
    expect(await checkConnector(target(s))).toBe("Connector status: ok");
    const read = await s.workspace("side").connectors.read("wiki", null);
    const [about, issues] = documents(read).sort((a, b) => a.title.localeCompare(b.title));
    expect(about?.title).toBe("About");
    const { rest, env, cwd } = JSON.parse(about?.text ?? "");
    expect({ rest, env }).toEqual({ rest: ["--flag"], env: {} });
    // Not in the workspace, where a project could tell npx what to run.
    expect(path.relative(s.t.dir, cwd)).toMatch(/^\.\.|^[A-Za-z]:/);
    expect(issues).toMatchObject({ title: "My issues", text: JSON.stringify({ of: "me" }) });
    expect((await s.call("PUT", "side/connectors/wiki/env", "{}")).status).toBe(409);
    expect((await s.call("PUT", "side/connectors/wiki/token", "{}")).status).toBe(409);
    expect(isRunning(pid())).toBe(true);
    await s.stop();
    expect(isRunning(pid())).toBe(false);
  });

  it("kills a server that does not stop, before DeskOS ends", async () => {
    const { entry, pid } = server("deaf");
    const s = await setup({ side: [entry] });
    expect(await checkConnector(target(s))).toBe("Connector status: ok");
    await s.stop();
    await expect.poll(() => isRunning(pid()), { timeout: 10_000 }).toBe(false);
  });

  it("asks for the values it needs, seals them, and shows them nowhere", async () => {
    const { entry, pid, wasStarted } = server();
    const s = await setup({ side: [{ ...entry, env: ["TEST_KEY", "TEST_SITE"] }] });
    const opts = target(s);
    const env = (one: boolean, two: boolean) => ({
      auth: "env",
      env: [
        { name: "TEST_KEY", is_set: one },
        { name: "TEST_SITE", is_set: two },
      ],
    });
    expect(await howToConnect(opts)).toEqual(env(false, false));
    expect(await setServerValues({ ...opts, values: { TEST_KEY: SECRET } })).toBe(
      "Values stored. Connector status: unauthorized (the MCP server needs values that are not set: TEST_SITE)",
    );
    expect(wasStarted()).toBe(false);
    expect(await howToConnect(opts)).toEqual(env(true, false));
    const listed = async () => (await s.call("GET", "side/connectors")).json.connectors[0];
    expect(await listed()).toMatchObject({
      has_secret: true,
      has_client_secret: null,
      values: env(true, false).env,
    });
    expect(await setServerValues({ ...opts, values: { TEST_SITE: "a b" } })).toBe(
      "Values stored. Connector status: ok",
    );
    const about = async () => {
      const [found] = documents(await s.workspace("side").connectors.read("wiki", null));
      return JSON.parse(found?.text ?? "").env;
    };
    expect(await about()).toEqual({ TEST_KEY: SECRET, TEST_SITE: "a b" });
    // A new value needs a new server.
    const before = pid();
    await setServerValues({ ...opts, values: { TEST_SITE: "c" } });
    expect(await about()).toEqual({ TEST_KEY: SECRET, TEST_SITE: "c" });
    expect(pid()).not.toBe(before);

    const shown = [
      (await s.call("GET", "side/connectors")).text,
      (await s.call("GET", "side/connectors/wiki/env")).text,
      (await s.call("GET", "side/audit")).text,
    ];
    expect(shown[2]).toContain("connector.values_set");
    const files = readdirSync(path.join(s.t.dir, "side", ".deskos"), {
      recursive: true,
      withFileTypes: true,
    })
      .filter((f) => f.isFile() && f.name === "secrets.json")
      .map((f) => readFileSync(path.join(f.parentPath, f.name), "utf8"));
    expect(files).toHaveLength(1);
    for (const text of [...shown, ...files, ...s.errors]) expect(text).not.toContain(SECRET);

    expect(await setServerValues({ ...opts, values: null })).toBe("Values removed.");
    expect(await listed()).toMatchObject({ has_secret: false, values: env(false, false).env });
    expect(await howToConnect(opts)).toEqual(env(false, false));
    expect(await checkConnector(opts)).toMatch(/unauthorized/);
    expect(await s.workspace("side").secrets.names()).toEqual([]);
  });

  it("two workspaces with the same connector id keep their values apart", async () => {
    const one = { ...server().entry, env: ["TEST_KEY"] };
    const two = { ...server().entry, env: ["TEST_KEY"] };
    const s = await setup({ job: [one], side: [two] });
    await setServerValues({ ...target(s, "job"), values: { TEST_KEY: SECRET } });
    expect(await checkConnector(target(s, "job"))).toBe("Connector status: ok");
    expect(await checkConnector(target(s))).toMatch(/not set: TEST_KEY/);
  });

  it("refuses bad values without quoting them", async () => {
    const { entry } = server();
    const { call } = await setup({ side: [{ ...entry, env: ["TEST_KEY"] }, gh] });
    const put = (env: unknown) => call("PUT", "side/connectors/wiki/env", JSON.stringify({ env }));
    const twoLines = `${SECRET}${String.fromCharCode(10)}x`;
    for (const env of [
      { OTHER_KEY: SECRET },
      { TEST_KEY: twoLines },
      { TEST_KEY: "" },
      SECRET,
      {},
    ]) {
      const { status, text } = await put(env);
      expect(status).toBe(400);
      expect(text).toContain("TEST_KEY");
      expect(text).not.toContain(SECRET);
    }
    // Nothing was stored, so it is not connected.
    const { connectors } = (await call("GET", "side/connectors")).json;
    expect(connectors.find((c: { id: string }) => c.id === "wiki").has_secret).toBe(false);
    expect((await call("GET", "side/connectors/gh/env")).status).toBe(409);
    expect((await call("GET", "side/connectors/nope/env")).status).toBe(404);
  });

  it("never starts one that is turned off", async () => {
    const { entry, wasStarted } = server();
    const s = await setup({ side: [{ ...entry, enabled: false }] });
    expect(await checkConnector(target(s))).toMatch(/turned off in config/);
    expect(wasStarted()).toBe(false);
  });

  it("says so when the program is not there", async () => {
    const s = await setup({ side: [{ ...server().entry, command: "deskos-no-such-program" }] });
    // Windows needs the program looked up first, which names it. Elsewhere the system says it.
    expect(await checkConnector(target(s))).toMatch(
      /status: error \(.*(deskos-no-such-program|could not start the MCP server \(ENOENT\))/,
    );
  });

  it.each([
    [{ command: undefined }, "command: "],
    [{ command: "./run me" }, "command: must be a program's name or its full path"],
    [{ kind: "chat" }, 'kind must be "docs"'],
    [{ env: { TEST_KEY: SECRET } }, "env: "],
    [{ env: [`TEST_KEY=${SECRET}`] }, "env.0: must be the name of an environment variable"],
    [{ env: ["TEST_KEY", "test_key"] }, "env: names must be unique"],
    [{ tools: ["echo"] }, "tools.0: "],
    [{ tools: [{ tool: "echo", arguments: {} }] }, "tools.0: "],
  ])("refuses the entry %#", async (more, problem) => {
    const { call } = await setup({ side: [{ ...server().entry, ...more }] });
    const { json, text } = await call("GET", "side/connectors");
    expect(json).toMatchObject({ connectors: [], problems: [{ id: "wiki" }] });
    expect(json.problems[0].problem).toContain(problem);
    expect(text).not.toContain(SECRET);
  });
});

describe("the token prompt", () => {
  /** A scripted terminal: records raw mode and everything shown. */
  function terminal(isTTY = true) {
    const raw: boolean[] = [];
    const stdin: SecretInput = Object.assign(new PassThrough(), {
      isTTY,
      setRawMode: (on: boolean) => raw.push(on),
    });
    let shown = "";
    const stderr = { write: (text: string) => (shown += text) };
    return { stdin: stdin as SecretInput & PassThrough, stderr, raw, shown: () => shown };
  }
  const key = (code: number) => String.fromCharCode(code);

  it("reads up to Enter, handles backspace, and shows only the prompt", async () => {
    const t = terminal();
    const value = readSecret("Token: ", t.stdin, t.stderr);
    t.stdin.write(` abx${key(127)}`);
    t.stdin.write(`cy${key(8)}${key(27)}d${key(13)}ignored`);
    expect(await value).toBe("abcd");
    expect(t.shown().trim()).toBe("Token:");
    expect(t.raw).toEqual([true, false]);
  });

  it("Ctrl+C or a closed terminal cancels and leaves raw mode", async () => {
    for (const act of [
      (s: PassThrough) => s.write(`ab${key(3)}`),
      (s: PassThrough) => s.end("ab"),
    ]) {
      const t = terminal();
      const value = readSecret("Token: ", t.stdin, t.stderr);
      act(t.stdin);
      await expect(value).rejects.toThrow("cancelled");
      expect(t.raw).toEqual([true, false]);
    }
  });

  it("reads everything from a pipe, without a prompt", async () => {
    const t = terminal(false);
    t.stdin.write("ab");
    t.stdin.end(`cd${key(10)}`);
    expect(await readSecret("Token: ", t.stdin, t.stderr)).toBe("abcd");
    expect(t.shown()).toBe("");
    expect(t.raw).toEqual([]);
  });

  const needed = [
    { name: "ONE", is_set: true },
    { name: "TWO", is_set: false },
  ];

  it("asks for one value after the other, and Enter keeps a stored one", async () => {
    const t = terminal();
    const values = readServerValues(needed, t.stdin, t.stderr);
    t.stdin.write(key(13));
    await expect.poll(t.shown).toContain("TWO (not shown): ");
    t.stdin.write(`b c${key(13)}`);
    expect(await values).toEqual({ TWO: "b c" });
    expect(t.shown()).toContain("ONE (not shown, Enter keeps the stored one): ");
    expect(t.shown()).not.toContain("b c");
    expect(t.raw).toEqual([true, false, true, false]);
  });

  it("does not go on without a value that was never given", async () => {
    const t = terminal();
    const values = readServerValues(needed.slice(1), t.stdin, t.stderr);
    t.stdin.write(key(13));
    await expect(values).rejects.toThrow("no value given for TWO");
  });

  it("takes a line for each value from a pipe", async () => {
    const t = terminal(false);
    t.stdin.end(["", "b c", ""].join(key(13) + key(10)));
    expect(await readServerValues(needed, t.stdin, t.stderr)).toEqual({ TWO: "b c" });
    expect(t.shown()).toBe("");
  });
});
