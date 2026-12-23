import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { HttpFetch } from "@deskos/connector-github";
import { definePack, PackCatalog, panelPoint } from "@deskos/core";
import { FakeOsAdapter } from "@deskos/os-fake";
import { FakeKeychain, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { connect, readSecret, type SecretInput } from "./connect.ts";
import { builtInConnectors } from "./connectors.ts";
import { Daemon } from "./daemon.ts";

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
    calls.push({ path: url.pathname, token });
    if (!GOOD.includes(token)) return new Response("{}", { status: 401 });
    if (url.pathname === "/user") return Response.json({ login: "octo", id: 1 });
    return Response.json(url.pathname.endsWith("/actions/runs") ? { workflow_runs: [] } : []);
  };
  return { calls, fetch };
}

const gh = { id: "gh", kind: "vcs", provider: "github", repositories: ["octo/garden"] };

async function setup(connectors: Record<string, unknown[]>) {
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
    connectorProviders: builtInConnectors({ fetch: github.fetch }),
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

describe("connectors from config", () => {
  it("sets one up without calling its source, and packs see it", async () => {
    const { workspace, call, github, errors } = await setup({ side: [gh] });
    expect((await call("GET", "side/connectors")).json).toMatchObject({
      connectors: [{ id: "gh", kind: "vcs", provider: "github", health: { status: "unknown" } }],
      problems: [],
    });
    expect(workspace("side").connectors.get("gh")?.effective).toEqual(["read"]);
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

  it.each([
    ["an unknown provider", { provider: "gitplace" }, /unknown provider "gitplace"/],
    ["the wrong kind", { kind: "email" }, /kind must be "vcs"/],
    ["a bad repository name", { repositories: ["../user"] }, /repositories\.0: .*owner\/name/],
    ["no repositories", { repositories: undefined }, /repositories/],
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
    await put(fakeToken("old"));
    expect(info()).toMatchObject({ health: { status: "unauthorized" }, effective: [] });
    await put(GOOD[1] as string);
    expect(info()).toMatchObject({ health: { status: "ok" }, effective: ["read"] });
    const before = github.calls.length;
    const removed = await call("DELETE", "side/connectors/gh/token");
    expect(removed.json.connector.health).toMatchObject({
      status: "unauthorized",
      message: "no GitHub token is set",
    });
    expect(github.calls).toHaveLength(before);
    expect(await workspace("side").secrets.names()).toEqual([]);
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
});
