/** M3-T06: modes over a real daemon with the fake desk: CRUD, hotkeys, activation, capture. */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type BusEvent, PackCatalog } from "@deskos/core";
import { DEFAULT_MONITOR, FakeOsAdapter } from "@deskos/os-fake";
import { FakeChatModel, FakeKeychain, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { Daemon } from "./daemon.ts";

// biome-ignore lint/suspicious/noExplicitAny: parsed JSON in assertions; the expectations check the shapes.
type Loose = any;
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const configMode = {
  id: "deep-work",
  name: "Deep work",
  layout: [
    { monitor: 1, zone: "left", open: [{ app: "editor", path: "/code" }] },
    { monitor: 2, zone: "full", open: [{ url: "http://localhost:3000" }] },
  ],
  hotkey: "Ctrl+Alt+1",
};

function setup(dir: string, extra: { modesA?: unknown[]; modesB?: unknown[] } = {}) {
  const configDir = path.join(dir, "config");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({
      workspaces: [
        {
          id: "a",
          name: "Side",
          type: "side-project",
          path: path.join(dir, "a"),
          modes: extra.modesA ?? [configMode],
        },
        {
          id: "b",
          name: "Home",
          type: "personal",
          path: path.join(dir, "b"),
          modes: extra.modesB ?? [],
        },
      ],
    }),
  );
  return configDir;
}

async function start(configDir: string, os: FakeOsAdapter) {
  const daemon = await Daemon.start({
    configDir,
    keychain: new FakeKeychain(),
    catalog: new PackCatalog([]),
    port: 0,
    chatModel: new FakeChatModel(),
    os,
  });
  let stopped = false;
  cleanups.push(() => (stopped ? undefined : daemon.stop(0)));
  const call = async (method: string, p: string, body?: unknown) => {
    const headers: Record<string, string> = { authorization: `Bearer ${daemon.token}` };
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(`${daemon.url}/api${p}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: (await res.json()) as Loose };
  };
  const stop = async () => {
    stopped = true;
    await daemon.stop(0);
  };
  return { daemon, call, stop };
}

const saved = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  layout: [{ monitor: 1, open: [{ deskos: "queue" }] }],
  ...extra,
});

describe("Modes (M3-T06)", () => {
  it("lists config modes first, read-only, then saved ones, with the desk's capabilities", async () => {
    const { dir, cleanup } = makeTempDir();
    cleanups.push(cleanup);
    const os = new FakeOsAdapter();
    const { call } = await start(setup(dir), os);
    expect(await call("POST", "/workspaces/a/modes", { mode: saved("calls") })).toMatchObject({
      status: 201,
      json: { mode: { id: "calls", layout: [{ monitor: 1, zone: "full" }] } },
    });
    const list = await call("GET", "/workspaces/a/modes");
    expect(list.status).toBe(200);
    expect(list.json.modes.map((m: Loose) => [m.mode.id, m.source, m.hotkey])).toEqual([
      ["deep-work", "config", { status: "bound" }],
      ["calls", "saved", null],
    ]);
    expect(list.json.desk).toEqual({ platform: "fake", capabilities: os.capabilities() });
    // Config modes are edited in config.json, not here.
    expect(
      await call("POST", "/workspaces/a/modes", { mode: saved("x"), replaces: "deep-work" }),
    ).toMatchObject({ status: 409, json: { error: "config_mode" } });
    expect(await call("DELETE", "/workspaces/a/modes/deep-work")).toMatchObject({
      status: 409,
      json: { error: "config_mode" },
    });
    expect(await call("POST", "/workspaces/a/modes", { mode: saved("deep-work") })).toMatchObject({
      status: 409,
      json: { error: "mode_exists" },
    });
  });

  it("edits, renames, reorders, and deletes saved modes, refusing bad input", async () => {
    const { dir, cleanup } = makeTempDir();
    cleanups.push(cleanup);
    const { call, daemon } = await start(setup(dir), new FakeOsAdapter());
    await call("POST", "/workspaces/a/modes", { mode: saved("one") });
    await call("POST", "/workspaces/a/modes", { mode: saved("two") });
    expect(
      await call("POST", "/workspaces/a/modes", {
        mode: saved("uno", { name: "Uno" }),
        replaces: "one",
      }),
    ).toMatchObject({ status: 200, json: { mode: { id: "uno", name: "Uno" } } });
    expect(await call("PUT", "/workspaces/a/modes/order", { ids: ["two", "uno"] })).toMatchObject({
      status: 200,
      json: { modes: [{ id: "two" }, { id: "uno" }] },
    });
    expect(await call("PUT", "/workspaces/a/modes/order", { ids: ["two"] })).toMatchObject({
      status: 404,
    });
    expect(await call("DELETE", "/workspaces/a/modes/uno")).toMatchObject({
      status: 200,
      json: { deleted: "uno" },
    });
    expect(await call("DELETE", "/workspaces/a/modes/uno")).toMatchObject({ status: 404 });
    expect(await call("DELETE", "/workspaces/a/modes/..%2F..%2Fx")).toMatchObject({ status: 404 });
    expect(
      await call("POST", "/workspaces/a/modes", { mode: saved("z"), replaces: "missing" }),
    ).toMatchObject({ status: 404, json: { error: "unknown_mode" } });
    const bad = await call("POST", "/workspaces/a/modes", {
      mode: { id: "bad", layout: [{ monitor: 1, open: [{ url: "file:///etc/passwd" }] }] },
    });
    expect(bad).toMatchObject({ status: 400, json: { error: "invalid_mode" } });
    expect(await call("POST", "/workspaces/a/modes", { mode: saved("q"), extra: 1 })).toMatchObject(
      {
        status: 400,
        json: { error: "bad_request" },
      },
    );
    const actions = (await daemon.workspace("a")?.audit.read({ action: "mode.*" }))?.entries.map(
      (e) => e.action,
    );
    expect(actions).toEqual([
      "mode.created",
      "mode.created",
      "mode.updated",
      "mode.reordered",
      "mode.deleted",
    ]);
  });

  it("binds hotkeys across workspaces, first claim wins, and rebinds on change", async () => {
    const { dir, cleanup } = makeTempDir();
    cleanups.push(cleanup);
    const os = new FakeOsAdapter();
    const { call } = await start(
      setup(dir, { modesB: [{ ...saved("home"), hotkey: "alt+ctrl+1" }] }),
      os,
    );
    expect(os.hotkeys).toEqual(["Ctrl+Alt+1"]);
    const b = await call("GET", "/workspaces/b/modes");
    expect(b.json.modes[0].hotkey).toEqual({
      status: "conflict",
      message: "Ctrl+Alt+1 already opens Deep work in Side",
    });
    // Same workspace, same combo: refused at save.
    expect(
      await call("POST", "/workspaces/a/modes", { mode: saved("x", { hotkey: "Ctrl+Alt+1" }) }),
    ).toMatchObject({ status: 409, json: { error: "hotkey_taken" } });
    await call("POST", "/workspaces/a/modes", { mode: saved("x", { hotkey: "Ctrl+Alt+2" }) });
    expect(os.hotkeys).toEqual(["Ctrl+Alt+1", "Ctrl+Alt+2"]);
    await call("POST", "/workspaces/a/modes", {
      mode: saved("y", { hotkey: "Ctrl+Alt+3" }),
      replaces: "x",
    });
    expect(os.hotkeys).toEqual(["Ctrl+Alt+1", "Ctrl+Alt+3"]);
    await call("DELETE", "/workspaces/a/modes/y");
    expect(os.hotkeys).toEqual(["Ctrl+Alt+1"]);
    // A registration the OS refuses is reported, not fatal.
    os.failNext("registerHotkey");
    await call("POST", "/workspaces/b/modes", { mode: saved("z", { hotkey: "Ctrl+Alt+9" }) });
    const z = (await call("GET", "/workspaces/b/modes")).json.modes.find(
      (m: Loose) => m.mode.id === "z",
    );
    expect(z.hotkey).toEqual({ status: "failed", message: "could not register Ctrl+Alt+9" });
  });

  it("activates from the UI and from a hotkey, audited and announced on the bus (F2 AC1)", async () => {
    const { dir, cleanup } = makeTempDir();
    cleanups.push(cleanup);
    const os = new FakeOsAdapter();
    const { call, daemon } = await start(setup(dir), os);
    const events: BusEvent[] = [];
    daemon.bus.subscribe("mode.activated", (e) => {
      events.push(e);
    });
    os.calls.length = 0;
    const r = await call("POST", "/workspaces/a/modes/deep-work/activate");
    expect(r.status).toBe(200);
    expect(r.json.result).toMatchObject({
      modeId: "deep-work",
      status: "opened",
      notes: ["Monitor 2 is not connected: its windows open on desktop 2 of monitor 1."],
    });
    expect(os.calls).toEqual([
      { op: "listMonitors" },
      { op: "openMode", modeId: "deep-work" },
      { op: "open", index: 0, monitorId: "m1", desktop: 0, target: "app:editor:/code" },
      { op: "open", index: 1, monitorId: "m1", desktop: 1, target: "url:http://localhost:3000" },
    ]);
    expect(os.press("Ctrl+Alt+1")).toBe(true);
    await expect.poll(() => events.length).toBe(2);
    expect(events.map((e) => [e.workspace_id, (e.payload as Loose).trigger])).toEqual([
      ["a", "ui"],
      ["a", "hotkey"],
    ]);
    const audit = (await daemon.workspace("a")?.audit.read({ action: "mode.activated" }))?.entries;
    expect(audit?.map((e) => [e.outcome, e.data?.trigger])).toEqual([
      ["ok", "ui"],
      ["ok", "hotkey"],
    ]);
    expect(await call("POST", "/workspaces/a/modes/nope/activate")).toMatchObject({ status: 404 });
    expect(await call("POST", "/workspaces/b/modes/deep-work/activate")).toMatchObject({
      status: 404,
    });
    expect(await call("POST", "/workspaces/a/modes/deep-work/activate", { x: 1 })).toMatchObject({
      status: 400,
    });
  });

  it("answers 'not supported on this OS' as a normal result (F2 AC3)", async () => {
    const { dir, cleanup } = makeTempDir();
    cleanups.push(cleanup);
    const os = new FakeOsAdapter({
      capabilities: { windowLayout: false, hotkeys: false, windowList: false },
    });
    const { call } = await start(setup(dir), os);
    const r = await call("POST", "/workspaces/a/modes/deep-work/activate");
    expect(r).toMatchObject({
      status: 200,
      json: {
        result: {
          status: "unsupported",
          message: "Not supported on this OS: opening and placing windows.",
        },
      },
    });
    const list = await call("GET", "/workspaces/a/modes");
    expect(list.json.modes[0].hotkey).toEqual({
      status: "unsupported",
      message: "Global hotkeys are not supported on this OS.",
    });
    expect(await call("POST", "/workspaces/a/modes/capture", { id: "now" })).toMatchObject({
      status: 200,
      json: {
        capture: {
          status: "unsupported",
          message: "Reading open windows is not supported on this OS.",
        },
      },
    });
  });

  it("captures the open windows as a draft without saving it", async () => {
    const { dir, cleanup } = makeTempDir();
    cleanups.push(cleanup);
    const os = new FakeOsAdapter({
      monitors: [DEFAULT_MONITOR],
      windows: [
        {
          id: "w1",
          app: "browser",
          monitorId: "m1",
          rect: { x: 960, y: 0, width: 960, height: 1040 },
          open: { kind: "url", url: "https://example.com/" },
        },
      ],
    });
    const { call } = await start(setup(dir), os);
    const r = await call("POST", "/workspaces/a/modes/capture", { id: "now", name: "Now" });
    expect(r.json.capture).toEqual({
      status: "ok",
      captured: 1,
      skipped: 0,
      mode: {
        id: "now",
        name: "Now",
        layout: [{ monitor: 1, zone: "right", open: [{ url: "https://example.com/" }] }],
      },
    });
    expect((await call("GET", "/workspaces/a/modes")).json.modes).toHaveLength(1);
    os.setWindows([]);
    expect((await call("POST", "/workspaces/a/modes/capture", { id: "now" })).json.capture).toEqual(
      {
        status: "empty",
        message: "No open window could be captured.",
      },
    );
    os.failNext("listWindows");
    expect((await call("POST", "/workspaces/a/modes/capture", { id: "now" })).json.capture).toEqual(
      {
        status: "failed",
        message: "could not read the open windows",
      },
    );
    expect(await call("POST", "/workspaces/a/modes/capture", { id: "Bad Id" })).toMatchObject({
      status: 400,
    });
  });

  it("keeps workspaces apart, survives a corrupt modes file, and unbinds on stop", async () => {
    const { dir, cleanup } = makeTempDir();
    cleanups.push(cleanup);
    const os = new FakeOsAdapter();
    const { call, stop } = await start(setup(dir), os);
    await call("POST", "/workspaces/b/modes", { mode: saved("home", { hotkey: "Ctrl+Alt+5" }) });
    expect(
      (await call("GET", "/workspaces/a/modes")).json.modes.map((m: Loose) => m.mode.id),
    ).toEqual(["deep-work"]);
    writeFileSync(path.join(dir, "b", ".deskos", "modes.json"), "{oops");
    expect(await call("GET", "/workspaces/b/modes")).toMatchObject({
      status: 500,
      json: { error: "modes_unreadable" },
    });
    // Another workspace's change still rebinds; b's broken file keeps its last state out.
    await call("POST", "/workspaces/a/modes", { mode: saved("x", { hotkey: "Ctrl+Alt+6" }) });
    expect(os.hotkeys).toEqual(["Ctrl+Alt+1", "Ctrl+Alt+6"]);
    await stop();
    expect(os.hotkeys).toEqual([]);
  });

  it("refuses config with duplicate mode ids", async () => {
    const { dir, cleanup } = makeTempDir();
    cleanups.push(cleanup);
    const configDir = setup(dir, { modesA: [configMode, configMode] });
    await expect(
      Daemon.start({
        configDir,
        keychain: new FakeKeychain(),
        catalog: new PackCatalog([]),
        port: 0,
        os: new FakeOsAdapter(),
      }),
    ).rejects.toThrow(/mode ids must be unique/);
  });
});
