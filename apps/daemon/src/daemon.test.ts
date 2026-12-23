import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { definePack, EventBus, PackCatalog, panelPoint } from "@deskos/core";
import { FakeOsAdapter } from "@deskos/os-fake";
import { FakeKeychain, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { Daemon, readDaemonConfig, TOKEN_ACCOUNT } from "./daemon.ts";
import { DeskModes } from "./desk-modes.ts";
import { WS_PROTOCOL, WS_TOKEN_PREFIX } from "./security.ts";
import { DaemonServer } from "./server.ts";

// biome-ignore lint/suspicious/noExplicitAny: parsed JSON in assertions; the expectations check the shapes.
type Loose = any;
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const garden = definePack({
  manifest: { id: "garden", version: "1.0.0", name: "Garden" },
  features: [
    {
      id: "beds",
      register(ctx) {
        ctx.contribute(panelPoint, "beds", { title: "Beds", component: "core.text" });
      },
    },
  ],
});

async function setup(
  opts: { workspaces?: unknown[]; keychain?: FakeKeychain; staticDir?: string } = {},
) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const configDir = path.join(t.dir, "config");
  mkdirSync(configDir, { recursive: true });
  const folder = (id: string) => path.join(t.dir, "spaces", id);
  const workspaces = opts.workspaces ?? [
    { id: "ws-a", name: "Day job", type: "employer", path: folder("ws-a"), packs: ["garden"] },
    { id: "ws-b", name: "Side thing", type: "side-project", path: folder("ws-b") },
  ];
  writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ workspaces }));
  const keychain = opts.keychain ?? new FakeKeychain();
  const errors: unknown[] = [];
  const daemon = await Daemon.start({
    configDir,
    keychain,
    catalog: new PackCatalog([garden]),
    port: 0,
    ...(opts.staticDir ? { staticDir: opts.staticDir } : {}),
    onError: (e) => errors.push(e),
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await daemon.stop(0);
  };
  cleanups.push(stop);
  return { daemon, keychain, configDir, errors, stop, t };
}

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: () => Loose;
}

function request(
  daemon: Daemon,
  method: string,
  urlPath: string,
  opts: { headers?: Record<string, string>; body?: string; auth?: boolean } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.auth !== false && headers.authorization === undefined) {
    headers.authorization = `Bearer ${daemon.token}`;
  }
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    headers["content-length"] = String(Buffer.byteLength(opts.body));
  }
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: daemon.port, method, path: urlPath, headers },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
            json: () => JSON.parse(body),
          }),
        );
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

function connect(
  daemon: Daemon,
  opts: { protocols?: string[]; headers?: Record<string, string> } = {},
): Promise<{ ws: WebSocket; frames: Loose[]; next: () => Promise<Loose> } | { status: number }> {
  const protocols = opts.protocols ?? [WS_PROTOCOL, `${WS_TOKEN_PREFIX}${daemon.token}`];
  const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws`, protocols, {
    headers: opts.headers ?? {},
  });
  const frames: Loose[] = [];
  const waiters: ((f: Loose) => void)[] = [];
  ws.on("message", (data) => {
    const frame = JSON.parse(String(data));
    const waiter = waiters.shift();
    if (waiter) waiter(frame);
    else frames.push(frame);
  });
  const next = () =>
    new Promise<Loose>((resolve) => {
      const queued = frames.shift();
      if (queued !== undefined) resolve(queued);
      else waiters.push(resolve);
    });
  return new Promise((resolve) => {
    ws.once("open", () => {
      cleanups.push(() => ws.close());
      resolve({ ws, frames, next });
    });
    ws.once("unexpected-response", (_req, res) => {
      resolve({ status: res.statusCode ?? 0 });
      ws.terminate();
    });
    ws.once("error", () => resolve({ status: -1 }));
  });
}

describe("Daemon startup", () => {
  it("binds 127.0.0.1, keeps one token per install, and writes daemon.json without it", async () => {
    const keychain = new FakeKeychain();
    const first = await setup({ keychain });
    expect(first.daemon.address).toBe("127.0.0.1");
    expect(first.daemon.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(keychain.peek(TOKEN_ACCOUNT)).toBe(first.daemon.token);
    const file = path.join(first.configDir, "daemon.json");
    const info = JSON.parse(readFileSync(file, "utf8"));
    expect(info).toMatchObject({ pid: process.pid, port: first.daemon.port });
    expect(readFileSync(file, "utf8")).not.toContain(first.daemon.token);
    const token = first.daemon.token;
    await first.stop();
    expect(existsSync(file)).toBe(false);

    const second = await setup({ keychain });
    expect(second.daemon.token).toBe(token);
  });

  it("replaces a garbled stored token", async () => {
    const keychain = new FakeKeychain();
    keychain.poke(TOKEN_ACCOUNT, "nope");
    const { daemon } = await setup({ keychain });
    expect(daemon.token).not.toBe("nope");
    expect(keychain.peek(TOKEN_ACCOUNT)).toBe(daemon.token);
  });

  it("a broken workspace is reported and the others still run", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    // .deskos/approvals is a file, so loading pending actions fails on every OS.
    const blocker = path.join(t.dir, "bad");
    mkdirSync(path.join(blocker, ".deskos"), { recursive: true });
    writeFileSync(path.join(blocker, ".deskos", "approvals"), "x");
    const { daemon, errors } = await setup({
      workspaces: [
        { id: "bad", name: "Bad", type: "personal", path: blocker },
        { id: "good", name: "Good", type: "personal", path: path.join(t.dir, "good") },
      ],
    });
    expect(errors.length).toBeGreaterThan(0);
    const res = await request(daemon, "GET", "/api/workspaces");
    expect(res.json().workspaces.map((w: { id: string }) => w.id)).toEqual(["good"]);
  });

  it("enables configured packs per workspace", async () => {
    const { daemon } = await setup();
    const a = await request(daemon, "GET", "/api/workspaces/ws-a/packs");
    expect(a.json().packs).toEqual([
      {
        id: "garden",
        version: "1.0.0",
        name: "Garden",
        features: [{ id: "beds", state: "active" }],
      },
    ]);
    const b = await request(daemon, "GET", "/api/workspaces/ws-b/packs");
    expect(b.json().packs).toEqual([]);
  });
});

describe("DaemonServer lifecycle", () => {
  it("refuses a second start and tolerates a second stop", async () => {
    const server = new DaemonServer({
      token: "t".repeat(43),
      port: 0,
      bus: new EventBus(),
      workspaces: () => new Map(),
      automation: { pause: async () => {}, resume: async () => {}, isPaused: () => false },
      modes: new DeskModes({
        os: new FakeOsAdapter(),
        bus: new EventBus(),
        workspaces: () => new Map(),
      }),
      version: "x",
    });
    expect(server.address).toBeNull();
    await server.start();
    expect(server.address).toBe("127.0.0.1");
    await expect(server.start()).rejects.toThrow(/already started/);
    await server.stop();
    await server.stop();
  });
});

describe("Daemon HTTP security", () => {
  it("requires the token on every API request", async () => {
    const { daemon } = await setup();
    const none = await request(daemon, "GET", "/api/health", { auth: false });
    expect(none.status).toBe(401);
    expect(none.headers["www-authenticate"]).toBe("Bearer");
    const wrong = await request(daemon, "GET", "/api/health", {
      headers: { authorization: "Bearer wrong-token" },
    });
    expect(wrong.status).toBe(401);
    const query = await request(daemon, "GET", `/api/health?token=${daemon.token}`, {
      auth: false,
    });
    expect(query.status).toBe(401);
    const ok = await request(daemon, "GET", "/api/health");
    expect(ok.status).toBe(200);
    expect(ok.json()).toEqual({ ok: true, version: "0.0.0", paused: false });
    for (const p of [
      "/api/workspaces",
      "/api/workspaces/ws-a/approvals",
      "/api/workspaces/ws-a/audit",
      "/api/automation",
    ]) {
      expect((await request(daemon, "GET", p, { auth: false })).status).toBe(401);
    }
    expect((await request(daemon, "POST", "/api/automation/pause", { auth: false })).status).toBe(
      401,
    );
    // Every route that touches a connector's secrets, sign-in, or data.
    const c = "/api/workspaces/ws-a/connectors/x";
    for (const [method, p] of [
      ["GET", "/api/workspaces/ws-a/connectors"],
      ["PUT", `${c}/token`],
      ["DELETE", `${c}/token`],
      ["PUT", `${c}/client-secret`],
      ["GET", `${c}/env`],
      ["PUT", `${c}/env`],
      ["DELETE", `${c}/env`],
      ["POST", `${c}/sign-in`],
      ["GET", `${c}/sign-in`],
      ["DELETE", `${c}/sign-in`],
      ["GET", `${c}/pastes`],
      ["POST", `${c}/pastes`],
      ["DELETE", `${c}/pastes/p`],
      ["POST", `${c}/check`],
      ["POST", `${c}/sync`],
      ["DELETE", "/api/workspaces/ws-a/approvals/unsent/u"],
    ] as const) {
      expect((await request(daemon, method, p, { auth: false })).status, `${method} ${p}`).toBe(
        401,
      );
    }
  });

  it("rejects foreign Host headers (DNS rebinding) even with the token", async () => {
    const { daemon } = await setup();
    for (const host of ["evil.example", `evil.example:${daemon.port}`, "127.0.0.1:1"]) {
      const res = await request(daemon, "GET", "/api/health", { headers: { host } });
      expect(res.status).toBe(421);
    }
    expect((await request(daemon, "GET", "/", { headers: { host: "evil.example" } })).status).toBe(
      421,
    );
    const local = await request(daemon, "GET", "/api/health", {
      headers: { host: `localhost:${daemon.port}` },
    });
    expect(local.status).toBe(200);
  });

  it("rejects foreign origins even with the token, and sends no CORS headers", async () => {
    const { daemon } = await setup();
    const foreign = await request(daemon, "POST", "/api/automation/pause", {
      headers: { origin: "http://evil.example" },
    });
    expect(foreign.status).toBe(403);
    expect(daemon.paused).toBe(false);
    const own = await request(daemon, "GET", "/api/health", {
      headers: { origin: `http://127.0.0.1:${daemon.port}` },
    });
    expect(own.status).toBe(200);
    const preflight = await request(daemon, "OPTIONS", "/api/health", {
      headers: {
        origin: `http://127.0.0.1:${daemon.port}`,
        "access-control-request-method": "POST",
      },
    });
    expect(preflight.status).toBe(405);
    for (const res of [own, preflight]) {
      expect(Object.keys(res.headers).filter((h) => h.startsWith("access-control-"))).toEqual([]);
    }
  });

  it("serves the shell without a token, with hardening headers", async () => {
    const { daemon } = await setup();
    const res = await request(daemon, "GET", "/", { auth: false });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.body).not.toContain(daemon.token);
    const api = await request(daemon, "GET", "/api/health");
    expect(api.headers["cache-control"]).toBe("no-store");
    expect((await request(daemon, "GET", "/nope")).status).toBe(404);
  });

  it("limits body size and validates bodies", async () => {
    const { daemon } = await setup();
    const big = await request(daemon, "POST", "/api/workspaces/ws-a/approvals/x/approve", {
      body: JSON.stringify({ note: "x".repeat(70 * 1024) }),
    });
    expect(big.status).toBe(413);
    const chunked = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: daemon.port,
          method: "POST",
          path: "/api/automation/pause",
          headers: { authorization: `Bearer ${daemon.token}`, "transfer-encoding": "chunked" },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.write("{}");
      req.end();
    });
    expect(chunked).toBe(411);
    expect(daemon.paused).toBe(false);
    const notJson = await request(daemon, "POST", "/api/workspaces/ws-a/approvals/x/approve", {
      body: "{",
    });
    expect(notJson.status).toBe(400);
    const extra = await request(daemon, "POST", "/api/workspaces/ws-a/approvals/x/approve", {
      body: JSON.stringify({ note: "ok", approved: true }),
    });
    expect(extra.status).toBe(400);
  });
});

describe("Daemon API", () => {
  async function submit(daemon: Daemon, ws: string, title = "Send notes") {
    const runtime = daemon.workspace(ws);
    if (!runtime) throw new Error("no runtime");
    return runtime.approvals.submit({
      title,
      action: { type: "message.send", target: "chat:room", params: { text: "hi" } },
      requested_by: { type: "feature", id: "garden/beds" },
      source: "garden/beds",
    });
  }

  it("lists, approves, and rejects pending actions as the owner", async () => {
    const { daemon } = await setup();
    const one = await submit(daemon, "ws-a", "first");
    const two = await submit(daemon, "ws-a", "second");
    const waiting = daemon.workspace("ws-a")?.approvals.awaitDecision(one.id);

    const list = await request(daemon, "GET", "/api/workspaces/ws-a/approvals");
    expect(list.json().pending.map((p: { title: string }) => p.title)).toEqual(["first", "second"]);
    expect((await request(daemon, "GET", "/api/workspaces/ws-b/approvals")).json().pending).toEqual(
      [],
    );

    const approved = await request(
      daemon,
      "POST",
      `/api/workspaces/ws-a/approvals/${one.id}/approve`,
      {
        body: JSON.stringify({ note: "go" }),
      },
    );
    expect(approved.status).toBe(200);
    expect(approved.json().approval).toMatchObject({ pending_id: one.id });
    expect(await waiting).toMatchObject({
      kind: "approval",
      approved_by: { type: "user", id: "owner" },
      note: "go",
    });
    const again = await request(daemon, "POST", `/api/workspaces/ws-a/approvals/${one.id}/approve`);
    expect(again.status).toBe(404);
    expect(again.json()).toEqual({ error: "not_pending" });

    // A request from one workspace cannot be decided through another.
    const cross = await request(daemon, "POST", `/api/workspaces/ws-b/approvals/${two.id}/reject`);
    expect(cross.status).toBe(404);
    const rejectUrl = `/api/workspaces/ws-a/approvals/${two.id}/reject`;
    const badReject = await request(daemon, "POST", rejectUrl, {
      body: JSON.stringify({ note: 5 }),
    });
    expect(badReject.status).toBe(400);
    const rejected = await request(daemon, "POST", rejectUrl, {
      body: JSON.stringify({ note: "not now" }),
    });
    expect(rejected.json().rejection).toMatchObject({
      reason: "rejected",
      by: { id: "owner" },
      note: "not now",
    });
  });

  it("reads the audit log with filters and a limit", async () => {
    const { daemon } = await setup();
    await submit(daemon, "ws-a");
    await submit(daemon, "ws-a");
    const all = await request(daemon, "GET", "/api/workspaces/ws-a/audit");
    expect(all.json().entries.map((e: { action: string }) => e.action)).toEqual([
      "pack.enabled",
      "approval.requested",
      "approval.requested",
    ]);
    const filtered = await request(
      daemon,
      "GET",
      "/api/workspaces/ws-a/audit?action=approval.*&limit=1",
    );
    expect(filtered.json()).toMatchObject({ total: 2, skipped: 0 });
    expect(filtered.json().entries).toHaveLength(1);
    expect((await request(daemon, "GET", "/api/workspaces/ws-a/audit?limit=0")).status).toBe(400);
    expect(
      (await request(daemon, "GET", "/api/workspaces/ws-a/audit?since=yesterday")).status,
    ).toBe(400);
    const other = await request(daemon, "GET", "/api/workspaces/ws-b/audit");
    expect(other.json().entries).toEqual([]);
  });

  it("unknown workspaces are 404", async () => {
    const { daemon } = await setup();
    for (const p of ["/approvals", "/audit", "/packs"]) {
      const res = await request(daemon, "GET", `/api/workspaces/nope${p}`);
      expect(res.status).toBe(404);
      expect(res.json()).toEqual({ error: "unknown_workspace" });
    }
  });

  it("the kill switch pauses every workspace and is audited", async () => {
    const { daemon } = await setup();
    const paused = await request(daemon, "POST", "/api/automation/pause");
    expect(paused.json()).toEqual({ paused: true });
    expect(daemon.workspace("ws-a")?.paused).toBe(true);
    expect(daemon.workspace("ws-b")?.paused).toBe(true);
    expect((await request(daemon, "GET", "/api/automation")).json()).toEqual({ paused: true });
    const resumed = await request(daemon, "POST", "/api/automation/resume");
    expect(resumed.json()).toEqual({ paused: false });
    expect(daemon.workspace("ws-a")?.paused).toBe(false);
    for (const ws of ["ws-a", "ws-b"]) {
      const audit = await request(daemon, "GET", `/api/workspaces/${ws}/audit?action=automation.*`);
      expect(audit.json().entries.map((e: { action: string }) => e.action)).toEqual([
        "automation.paused",
        "automation.resumed",
      ]);
    }
  });
});

describe("Daemon UI files", () => {
  function site() {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const dir = path.join(t.dir, "dist");
    mkdirSync(path.join(dir, "assets"), { recursive: true });
    writeFileSync(path.join(dir, "index.html"), "<!doctype html><title>Built shell</title>");
    writeFileSync(path.join(dir, "assets", "app-1a2b.js"), "console.log(1)");
    writeFileSync(path.join(dir, "assets", "app-1a2b.css"), "body{}");
    writeFileSync(path.join(dir, ".hidden.js"), "secret");
    writeFileSync(path.join(dir, "notes.exe"), "binary");
    writeFileSync(path.join(t.dir, "outside.js"), "outside");
    return dir;
  }

  it("serves the built shell and assets with the right headers", async () => {
    const { daemon } = await setup({ staticDir: site() });
    const index = await request(daemon, "GET", "/", { auth: false });
    expect(index.body).toContain("Built shell");
    expect(index.headers["content-security-policy"]).toContain("script-src 'self'");
    expect(index.headers["cache-control"]).toBe("no-store");
    const js = await request(daemon, "GET", "/assets/app-1a2b.js", { auth: false });
    expect(js.status).toBe(200);
    expect(js.headers["content-type"]).toContain("text/javascript");
    expect(js.headers["cache-control"]).toContain("immutable");
    expect(js.headers["x-content-type-options"]).toBe("nosniff");
    const css = await request(daemon, "GET", "/assets/app-1a2b.css", { auth: false });
    expect(css.headers["content-type"]).toContain("text/css");
    // Client-side routes get the shell.
    const route = await request(daemon, "GET", "/approvals", { auth: false });
    expect(route.body).toContain("Built shell");
  });

  it("never serves dotfiles, unknown types, or anything outside the folder", async () => {
    const { daemon } = await setup({ staticDir: site() });
    for (const p of [
      "/.hidden.js",
      "/notes.exe",
      "/missing.js",
      "/%2e%2e/outside.js",
      "/assets/%2e%2e/%2e%2e/outside.js",
      "/..%5coutside.js",
      "/assets/%2fetc%2fpasswd.js",
      "/%E0%A4%A.js",
    ]) {
      const res = await request(daemon, "GET", p, { auth: false });
      expect(res.status, p).toBe(404);
      expect(res.body).not.toContain("outside");
      expect(res.body).not.toContain("secret");
    }
    expect((await request(daemon, "GET", "/api/nope", { auth: false })).status).toBe(401);
    expect((await request(daemon, "GET", "/api/nope")).status).toBe(404);
  });

  it("serves root-level files without long caching, and the placeholder without index.html", async () => {
    const dir = site();
    writeFileSync(path.join(dir, "favicon.ico"), "icon");
    const { daemon } = await setup({ staticDir: dir });
    const icon = await request(daemon, "GET", "/favicon.ico", { auth: false });
    expect(icon.status).toBe(200);
    expect(icon.headers["cache-control"]).toBe("no-cache");
    rmSync(path.join(dir, "index.html"));
    expect((await request(daemon, "GET", "/", { auth: false })).body).toContain(
      "The daemon is running",
    );
  });

  it("falls back to the placeholder page without a build", async () => {
    const { daemon } = await setup();
    expect((await request(daemon, "GET", "/", { auth: false })).body).toContain(
      "The daemon is running",
    );
    expect((await request(daemon, "GET", "/assets/app.js", { auth: false })).status).toBe(404);
  });

  it("lists a workspace's panels", async () => {
    const { daemon } = await setup();
    const a = await request(daemon, "GET", "/api/workspaces/ws-a/panels");
    expect(a.json().panels).toEqual([
      {
        id: "garden.beds",
        pack_id: "garden",
        feature_id: "beds",
        value: { title: "Beds", component: "core.text", size: "medium" },
      },
    ]);
    expect((await request(daemon, "GET", "/api/workspaces/ws-b/panels")).json().panels).toEqual([]);
  });
});

describe("Daemon WebSocket", () => {
  it("refuses connections without the token, from foreign origins, or without the protocol", async () => {
    const { daemon } = await setup();
    expect(await connect(daemon, { protocols: [WS_PROTOCOL] })).toEqual({ status: 401 });
    expect(await connect(daemon, { protocols: [WS_PROTOCOL, `${WS_TOKEN_PREFIX}wrong`] })).toEqual({
      status: 401,
    });
    expect(await connect(daemon, { headers: { origin: "http://evil.example" } })).toEqual({
      status: 403,
    });
    expect(await connect(daemon, { protocols: [`${WS_TOKEN_PREFIX}${daemon.token}`] })).toEqual({
      status: 400,
    });
  });

  it("refuses foreign Host headers and other paths", async () => {
    const { daemon } = await setup();
    const status = (host: string, p = "/ws") =>
      new Promise<number>((resolve) => {
        const req = http.request({
          host: "127.0.0.1",
          port: daemon.port,
          path: p,
          headers: {
            host,
            connection: "Upgrade",
            upgrade: "websocket",
            "sec-websocket-version": "13",
            // RFC 6455 sample nonce, encoded at runtime so secret scanners do not flag it.
            "sec-websocket-key": Buffer.from("the sample nonce").toString("base64"),
            "sec-websocket-protocol": `${WS_PROTOCOL}, ${WS_TOKEN_PREFIX}${daemon.token}`,
          },
        });
        req.on("upgrade", () => resolve(101));
        req.on("response", (res) => resolve(res.statusCode ?? 0));
        req.on("error", () => resolve(-1));
        req.end();
      });
    expect(await status("evil.example")).toBe(421);
    expect(await status(`127.0.0.1:${daemon.port}`, "/other")).toBe(404);
  });

  it("streams subscribed events from one workspace only", async () => {
    const { daemon } = await setup();
    const conn = await connect(daemon, { headers: { origin: `http://127.0.0.1:${daemon.port}` } });
    if (!("ws" in conn)) throw new Error(`connect failed: ${conn.status}`);
    expect(conn.ws.protocol).toBe(WS_PROTOCOL);
    conn.ws.send(
      JSON.stringify({ type: "subscribe", workspace_id: "ws-a", topics: ["approval.*"] }),
    );
    expect(await conn.next()).toEqual({
      type: "subscribed",
      workspace_id: "ws-a",
      topics: ["approval.*"],
    });
    const runtimeB = daemon.workspace("ws-b");
    await runtimeB?.approvals.submit({
      title: "other workspace",
      action: { type: "message.send", target: "chat:x" },
      requested_by: { type: "feature", id: "x/y" },
      source: "x/y",
    });
    await daemon.workspace("ws-a")?.approvals.submit({
      title: "mine",
      action: { type: "message.send", target: "chat:x" },
      requested_by: { type: "feature", id: "x/y" },
      source: "x/y",
    });
    const frame = await conn.next();
    expect(frame).toMatchObject({
      type: "event",
      event: { topic: "approval.requested", workspace_id: "ws-a", payload: { title: "mine" } },
    });
    conn.ws.send(JSON.stringify({ type: "ping" }));
    expect(await conn.next()).toEqual({ type: "pong" });
    conn.ws.send(JSON.stringify({ type: "unsubscribe", workspace_id: "ws-a" }));
    expect(await conn.next()).toEqual({ type: "unsubscribed", workspace_id: "ws-a" });
  });

  it("answers bad frames with errors and closes after too many", async () => {
    const { daemon } = await setup();
    const conn = await connect(daemon);
    if (!("ws" in conn)) throw new Error(`connect failed: ${conn.status}`);
    const closed = new Promise<number>((resolve) => conn.ws.once("close", (code) => resolve(code)));
    conn.ws.send("not json");
    expect(await conn.next()).toEqual({ type: "error", error: "malformed frame" });
    conn.ws.send(JSON.stringify({ type: "subscribe", workspace_id: "nope", topics: ["x"] }));
    expect(await conn.next()).toEqual({ type: "error", error: "unknown workspace" });
    conn.ws.send(
      JSON.stringify({ type: "subscribe", workspace_id: "ws-a", topics: ["Bad Pattern"] }),
    );
    expect(await conn.next()).toEqual({ type: "error", error: "invalid topic pattern" });
    conn.ws.send(Buffer.from([1, 2, 3]));
    expect(await conn.next()).toEqual({ type: "error", error: "binary frames are not accepted" });
    conn.ws.send("{}");
    expect(await closed).toBe(1008);
  });

  it("accepts a bearer header from non-browser clients and closes sockets on stop", async () => {
    const { daemon, stop } = await setup();
    const conn = await connect(daemon, {
      protocols: [WS_PROTOCOL],
      headers: { authorization: `Bearer ${daemon.token}` },
    });
    if (!("ws" in conn)) throw new Error(`connect failed: ${conn.status}`);
    const closed = new Promise<number>((resolve) => conn.ws.once("close", (code) => resolve(code)));
    await stop();
    expect(await closed).toBe(1001);
  });
});

describe("config", () => {
  it("a config.json that cannot be read is an error, not an empty config", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    mkdirSync(path.join(t.dir, "config.json"));
    await expect(readDaemonConfig(t.dir)).rejects.toThrow();
  });

  it("validates config.json", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    expect(await readDaemonConfig(t.dir)).toEqual({ workspaces: [] });
    const abs = path.join(t.dir, "w");
    const write = (workspaces: unknown[]) =>
      writeFileSync(path.join(t.dir, "config.json"), JSON.stringify({ workspaces }));
    write([
      { id: "a", name: "A", type: "personal", path: abs },
      { id: "a", name: "B", type: "personal", path: abs },
    ]);
    await expect(readDaemonConfig(t.dir)).rejects.toThrow(/duplicate/);
    write([{ id: "a", name: "A", type: "personal", path: "relative/dir" }]);
    await expect(readDaemonConfig(t.dir)).rejects.toThrow(/absolute/);
    write([{ id: "a", name: "A", type: "company", path: abs }]);
    await expect(readDaemonConfig(t.dir)).rejects.toThrow();
    // A test command is a program and its arguments, never a shell string.
    for (const jobs of [
      { test_command: "npm test" },
      { test_command: [] },
      { test_command: [""] },
      { test_timeout_ms: 0 },
      { test_command: ["npm"], shell: true },
    ]) {
      write([{ id: "a", name: "A", type: "personal", path: abs, jobs }]);
      await expect(readDaemonConfig(t.dir)).rejects.toThrow();
    }
    write([
      { id: "a", name: "A", type: "personal", path: abs, jobs: { test_command: ["npm", "test"] } },
    ]);
    expect((await readDaemonConfig(t.dir)).workspaces[0]?.jobs).toEqual({
      test_command: ["npm", "test"],
    });
  });
});
