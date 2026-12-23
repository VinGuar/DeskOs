import { monitorSchema, type ResolvedMode, windowInfoSchema } from "@deskos/core";
import { FakeClock } from "@deskos/testkit";
import { describe, expect, it } from "vitest";
import { CODE_APP, FakeMacDesk, FINDER_APP, MONITOR_1, MONITOR_2, rawWindow } from "./fake-desk.ts";
import { CMD, CONTROL, OPTION, SHIFT } from "./keys.ts";
import { FINDER, TERMINAL } from "./launch.ts";
import { ACCESS_MESSAGE, MacOsAdapter, type MacTiming } from "./mac-os-adapter.ts";

const HALF_LEFT = { x: 0, y: 25, width: 720, height: 800 };

function setup(timing: Partial<MacTiming> = {}) {
  const desk = new FakeMacDesk();
  const clock = new FakeClock();
  const errors: string[] = [];
  const notes: [string, string][] = [];
  const os = new MacOsAdapter({
    configDir: "/Users/me/Library/Application Support/DeskOS",
    home: "/Users/me",
    clock,
    spawnHelper: desk.spawn,
    timing,
    notifier: async (title, body) => {
      if (title === "fail") throw new Error("osascript said no");
      notes.push([title, body]);
    },
    onError: (err) => errors.push(err instanceof Error ? err.message : String(err)),
  });
  desk.apps = { code: CODE_APP, finder: FINDER_APP };
  /** Runs a call while time passes, the way the real clock would. */
  const settle = async <T>(p: Promise<T>, ms = 60_000): Promise<T> => {
    await clock.tick(ms);
    return p;
  };
  return { desk, clock, os, errors, notes, settle };
}

function mode(...placements: ResolvedMode["placements"]): ResolvedMode {
  return { id: "work", placements };
}

const chrome = {
  path: "/Applications/Google Chrome.app",
  bundleId: "com.google.Chrome",
  name: "Google Chrome",
};
const safari = {
  path: "/Applications/Safari.app",
  bundleId: "com.apple.Safari",
  name: "Safari",
};
const firefox = {
  path: "/Applications/Firefox.app",
  bundleId: "org.mozilla.firefox",
  name: "Firefox",
};

function codeWindow(over: Parameters<typeof rawWindow>[0] = {}) {
  return rawWindow({ app: "Code", bundleId: "com.microsoft.VSCode", pid: 300, ...over });
}

function finderWindow(document: string) {
  return rawWindow({
    app: "Finder",
    bundleId: "com.apple.finder",
    bundlePath: FINDER.path,
    pid: 200,
    title: document.split("/").at(-1) ?? "",
    document,
  });
}

describe("MacOsAdapter: the desk", () => {
  it("says what it can do without starting anything", () => {
    const { os, desk } = setup();
    expect(os.platform).toBe("mac");
    expect(os.configDir()).toBe("/Users/me/Library/Application Support/DeskOS");
    expect(os.capabilities()).toEqual({
      hotkeys: true,
      windowLayout: true,
      virtualDesktops: false,
      monitors: true,
      notifications: true,
      focusWindow: true,
      windowList: true,
    });
    expect(desk.processes).toHaveLength(0);
  });

  it("lists screens in points, with their scale", async () => {
    const { os, desk } = setup();
    desk.monitors = [MONITOR_1, MONITOR_2];
    const r = await os.listMonitors();
    expect(r).toEqual({
      ok: true,
      value: [
        {
          id: "1",
          primary: true,
          bounds: MONITOR_1.bounds,
          workArea: MONITOR_1.workArea,
          scale: 2,
        },
        {
          id: "2",
          primary: false,
          bounds: MONITOR_2.bounds,
          workArea: MONITOR_2.workArea,
          scale: 1,
        },
      ],
    });
    if (r.ok) for (const m of r.value) expect(monitorSchema.safeParse(m).success).toBe(true);
    desk.monitors = [];
    expect(await os.listMonitors()).toEqual({
      ok: false,
      reason: "failed",
      message: "No screen was found.",
    });
  });

  it("lists the windows people work in, with how to open them again", async () => {
    const { os, desk } = setup();
    desk.monitors = [MONITOR_1, MONITOR_2];
    const editor = codeWindow({ id: 11, title: "plan.md", document: "/Users/me/plan.md" });
    const files = finderWindow("/Users/me/Work");
    files.id = 12;
    files.rect = { x: 1600, y: 100, width: 900, height: 600 };
    desk.windows = [
      rawWindow({ layer: 25, app: "Control Center" }),
      editor,
      rawWindow({ subrole: "AXDialog" }),
      codeWindow({ onScreen: false, minimized: true }),
      rawWindow({ onScreen: false }),
      files,
    ];
    const r = await os.listWindows();
    expect(r.ok && r.value.map((w) => [w.id, w.app, w.monitorId, w.open])).toEqual([
      [
        "11",
        "Visual Studio Code",
        "1",
        { kind: "app", app: "Visual Studio Code", path: "/Users/me/plan.md" },
      ],
      ["12", "Finder", "2", { kind: "folder", path: "/Users/me/Work" }],
    ]);
    if (r.ok) for (const w of r.value) expect(windowInfoSchema.safeParse(w).success).toBe(true);
    expect(desk.requests.find((q) => q.op === "windows")?.args).toEqual({});
    expect(desk.ops()).not.toContain("access");
  });

  it("still lists windows without Accessibility access, and asks for it once", async () => {
    const { os, desk } = setup();
    desk.trusted = false;
    desk.windows = [codeWindow({ id: 21, title: "plan.md", document: "/Users/me/plan.md" })];
    const r = await os.listWindows();
    expect(r).toEqual({
      ok: true,
      value: [
        {
          id: "21",
          app: "Visual Studio Code",
          monitorId: "1",
          rect: { x: 100, y: 100, width: 800, height: 600 },
        },
      ],
    });
    await os.listWindows();
    expect(desk.requests.filter((q) => q.op === "access")).toEqual([
      { op: "access", args: { prompt: true } },
    ]);
  });

  it("never shows the Accessibility prompt when told not to", async () => {
    const desk = new FakeMacDesk();
    desk.trusted = false;
    desk.windows = [codeWindow()];
    const os = new MacOsAdapter({
      configDir: "/cfg",
      clock: new FakeClock(),
      spawnHelper: desk.spawn,
      promptForAccess: false,
    });
    expect(await os.listWindows()).toMatchObject({ ok: true });
    expect(await os.focusWindow({ id: String(desk.windows[0]?.id) })).toMatchObject({
      message: ACCESS_MESSAGE,
    });
    expect(desk.ops()).not.toContain("access");
  });

  it("focuses a window by the id it listed", async () => {
    const { os, desk } = setup();
    desk.windows = [rawWindow({ id: 31 })];
    expect(await os.focusWindow({ id: "31" })).toEqual({ ok: true, value: undefined });
    expect(await os.focusWindow({ id: "32" })).toMatchObject({
      ok: false,
      message: "That window is closed.",
    });
    for (const id of ["x31", "0", "-1", "1.5", "12345678901234567"]) {
      expect(await os.focusWindow({ id }), id).toMatchObject({
        ok: false,
        message: "No such window.",
      });
    }
    expect(desk.requests.filter((q) => q.op === "focus")).toHaveLength(2);
    desk.trusted = false;
    expect(await os.focusWindow({ id: "31" })).toMatchObject({
      ok: false,
      message: ACCESS_MESSAGE,
    });
  });

  it("shows notifications through Notification Center", async () => {
    const { os, notes, desk } = setup();
    expect(await os.notify({ title: "Build done", body: "All green" })).toEqual({
      ok: true,
      value: undefined,
    });
    expect(await os.notify({ title: "Morning" })).toMatchObject({ ok: true });
    expect(notes).toEqual([
      ["Build done", "All green"],
      ["Morning", ""],
    ]);
    expect(await os.notify({ title: "" })).toMatchObject({ ok: false });
    expect(await os.notify({ title: "fail" })).toEqual({
      ok: false,
      reason: "failed",
      message: "osascript said no",
    });
    expect(desk.processes).toHaveLength(0);
  });

  it("tells monitor listeners once a burst of display changes is over", async () => {
    const { os, desk, clock } = setup();
    const seen: number[] = [];
    const sub = os.onMonitorsChanged((m) => seen.push(m.length));
    await clock.tick(0);
    desk.monitors = [MONITOR_1, MONITOR_2];
    desk.helper.emit('{"event":"displays"}');
    desk.helper.emit('{"event":"displays"}');
    await clock.tick(500);
    expect(seen).toEqual([2]);
    sub.dispose();
    desk.helper.emit('{"event":"displays"}');
    await clock.tick(500);
    expect(seen).toEqual([2]);
  });

  it("answers failed, never throwing, when the helper cannot start", async () => {
    const { os, desk } = setup();
    desk.start = {
      stderr: "dyld: Library not loaded: /System/Library/Frameworks/Carbon.framework/Carbon\n",
      exitCode: 1,
    };
    expect(await os.listMonitors()).toEqual({
      ok: false,
      reason: "failed",
      message:
        "The Mac helper stopped while starting: dyld: Library not loaded: /System/Library/Frameworks/Carbon.framework/Carbon",
    });
    expect(await os.registerHotkey("Ctrl+Alt+1", () => {})).toMatchObject({
      ok: false,
      message: expect.stringMatching(/^Could not register Ctrl\+Option\+1: The Mac helper/),
    });
    expect(await os.listWindows()).toMatchObject({ ok: false });
    expect(
      await os.openMode(
        mode({ monitorId: "1", rect: HALF_LEFT, open: { kind: "app", app: "code" } }),
      ),
    ).toMatchObject({ ok: false });
  });

  it("starts a fresh helper after one got stuck", async () => {
    const { os, desk, settle } = setup({ requestMs: 1000 });
    desk.failNext("windows", "hang");
    expect(await settle(os.listWindows(), 1000)).toMatchObject({
      ok: false,
      message: "The Mac helper did not answer in time (windows).",
    });
    expect(await os.listMonitors()).toMatchObject({ ok: true });
    expect(desk.processes).toHaveLength(2);
  });

  it("is done after close", async () => {
    const { os, desk } = setup();
    await os.listMonitors();
    await os.close();
    expect(desk.helper.alive).toBe(false);
    expect(await os.listMonitors()).toEqual({
      ok: false,
      reason: "failed",
      message: "DeskOS stopped using this desk.",
    });
  });
});

describe("MacOsAdapter: hotkeys", () => {
  it("binds by normalized combo, runs the callback on a press, and unbinds once", async () => {
    const { os, desk, clock } = setup();
    let hits = 0;
    const r = await os.registerHotkey("shift+ctrl+alt+f19", () => hits++);
    if (!r.ok) throw new Error(r.message);
    expect([...desk.hotkeys.values()]).toEqual([
      { modifiers: CONTROL | OPTION | SHIFT, keyCode: 0x50 },
    ]);
    const [id] = desk.hotkeys.keys();
    desk.press(id ?? 0);
    expect(hits).toBe(1);
    expect(await os.registerHotkey("Ctrl+Alt+Shift+F19", () => {})).toEqual({
      ok: false,
      reason: "failed",
      message: "Ctrl+Option+Shift+F19 is already registered",
    });
    r.value.dispose();
    r.value.dispose();
    await clock.tick(0);
    expect(desk.ops().filter((op) => op === "unregisterHotkey")).toHaveLength(1);
    expect(desk.hotkeys.size).toBe(0);
    desk.press(id ?? 0);
    expect(hits).toBe(1);
  });

  it("sends the character of letter and digit keys, for other keyboard layouts", async () => {
    const { os, desk } = setup();
    await os.registerHotkey("Cmd+Shift+K", () => {});
    expect([...desk.hotkeys.values()]).toEqual([
      { modifiers: CMD | SHIFT, keyCode: 0x28, character: "K" },
    ]);
  });

  it("refuses keys a Mac lacks, and combos macOS or another app holds", async () => {
    const { os, desk } = setup();
    expect(await os.registerHotkey("Ctrl+Alt+F24", () => {})).toEqual({
      ok: false,
      reason: "failed",
      message: "F24 is not on a Mac keyboard.",
    });
    expect(desk.processes).toHaveLength(0);
    desk.taken.add(`${CMD | SHIFT}:${0x28}`);
    expect(await os.registerHotkey("Cmd+Shift+K", () => {})).toEqual({
      ok: false,
      reason: "failed",
      message: "Shift+Cmd+K is already used by another app.",
    });
    expect(await os.registerHotkey("Alt+Shift+1", () => {})).toEqual({
      ok: false,
      reason: "failed",
      message: "macOS does not allow Option+Shift+1: a hotkey needs Ctrl or Cmd too.",
    });
  });

  it("restores hotkeys when the helper dies, backing off if it keeps dying", async () => {
    const { os, desk, clock, errors } = setup();
    let hits = 0;
    await os.registerHotkey("Ctrl+Alt+1", () => hits++);
    desk.helper.exit(1);
    await clock.tick(0);
    expect(errors).toEqual(["The Mac helper stopped; starting it again for the hotkeys."]);
    expect(desk.hotkeys.size).toBe(0);
    await clock.tick(1000);
    expect(desk.processes).toHaveLength(2);
    expect(desk.hotkeys.size).toBe(1);
    desk.press([...desk.hotkeys.keys()][0] ?? 0);
    expect(hits).toBe(1);
    desk.helper.exit(1);
    await clock.tick(1000);
    expect(desk.processes).toHaveLength(2);
    await clock.tick(1000);
    expect(desk.processes).toHaveLength(3);
  });
});

describe("MacOsAdapter: opening a mode", () => {
  it("launches the app, waits for its window, and places it (F2 AC1)", async () => {
    const { os, desk, settle } = setup();
    const opened = codeWindow({ title: "Visual Studio Code" });
    desk.onLaunch = (l) => (l.app === CODE_APP.path ? { window: opened, afterListings: 3 } : null);
    const r = await settle(
      os.openMode(mode({ monitorId: "1", rect: HALF_LEFT, open: { kind: "app", app: "code" } })),
    );
    expect(r).toEqual({ ok: true, value: [{ index: 0, result: { ok: true, value: undefined } }] });
    expect(desk.launches).toEqual([{ app: CODE_APP.path }]);
    expect(desk.ops()).toEqual([
      "monitors",
      "findApp",
      "windows",
      "launch",
      "windows",
      "windows",
      "windows",
      "place",
      "windows",
    ]);
    expect(desk.requests.find((q) => q.op === "findApp")?.args).toEqual({ name: "code" });
    expect(desk.requests.find((q) => q.op === "windows")?.args).toEqual({
      bundles: ["com.microsoft.vscode"],
    });
    expect(desk.requests.find((q) => q.op === "place")?.args).toEqual({
      window: opened.id,
      pid: opened.pid,
      rect: HALF_LEFT,
      raise: true,
    });
    expect(opened.rect).toEqual(HALF_LEFT);
  });

  it("moves the same window instead of opening another when the mode runs again (F2 AC4)", async () => {
    const { os, desk, settle } = setup();
    desk.browser = chrome;
    const opened = rawWindow({ app: "Google Chrome", bundleId: chrome.bundleId, pid: 400 });
    desk.onLaunch = () => ({ window: opened, afterListings: 1 });
    const m = mode({
      monitorId: "1",
      rect: HALF_LEFT,
      open: { kind: "url", url: "https://x.test" },
    });
    await settle(os.openMode(m));
    expect(desk.launches).toEqual([
      { app: chrome.path, args: ["--new-window", "https://x.test/"], newInstance: true },
    ]);
    opened.rect = { x: 500, y: 500, width: 300, height: 300 };
    desk.requests.length = 0;
    expect(await settle(os.openMode(m))).toMatchObject({
      ok: true,
      value: [{ result: { ok: true } }],
    });
    expect(desk.launches).toHaveLength(1);
    expect(desk.ops()).toEqual(["monitors", "defaultBrowser", "windows", "place"]);
    expect(opened.rect).toEqual(HALF_LEFT);
  });

  it("does not take a new process's window that reuses an old window number", async () => {
    const { os, desk, settle } = setup();
    desk.browser = chrome;
    const first = rawWindow({ app: "Google Chrome", bundleId: chrome.bundleId, pid: 400 });
    desk.onLaunch = () => ({ window: first, afterListings: 1 });
    const m = mode({
      monitorId: "1",
      rect: HALF_LEFT,
      open: { kind: "url", url: "https://x.test" },
    });
    await settle(os.openMode(m));
    first.pid = 401;
    const second = rawWindow({ app: "Google Chrome", bundleId: chrome.bundleId, pid: 401 });
    desk.onLaunch = () => ({ window: second, afterListings: 1 });
    await settle(os.openMode(m));
    expect(desk.launches).toHaveLength(2);
  });

  it("reuses a Finder window already on the folder", async () => {
    const { os, desk, settle } = setup();
    const files = finderWindow("/Users/me/Work");
    desk.windows = [files];
    const r = await settle(
      os.openMode(
        mode({
          monitorId: "1",
          rect: MONITOR_1.workArea,
          open: { kind: "folder", path: "~/work/" },
        }),
      ),
    );
    expect(r).toMatchObject({ ok: true, value: [{ result: { ok: true } }] });
    expect(desk.launches).toEqual([]);
    expect(desk.ops()).toEqual(["monitors", "windows", "place"]);
    expect(desk.requests[1]?.args).toEqual({ bundles: ["com.apple.finder"] });
    expect(files.rect).toEqual(MONITOR_1.workArea);
  });

  it("opens folders, pages, and terminals in new windows", async () => {
    const { os, desk, settle } = setup();
    desk.browser = firefox;
    desk.onLaunch = (l) => {
      if (l.app === FINDER.path)
        return { window: finderWindow(l.files?.[0] ?? ""), afterListings: 1 };
      const bundleId = l.app === TERMINAL.path ? "com.apple.Terminal" : firefox.bundleId;
      return { window: rawWindow({ bundleId, pid: 500 }), afterListings: 1 };
    };
    const r = await settle(
      os.openMode(
        mode(
          { monitorId: "1", rect: HALF_LEFT, open: { kind: "folder", path: "/Users/me/My Work" } },
          {
            monitorId: "1",
            rect: HALF_LEFT,
            open: { kind: "url", url: "https://example.com/a?b=1" },
          },
          { monitorId: "1", rect: HALF_LEFT, open: { kind: "terminal", cwd: "~/code" } },
        ),
      ),
    );
    expect(r.ok && r.value.map((p) => p.result.ok)).toEqual([true, true, true]);
    expect(desk.launches).toEqual([
      { app: FINDER.path, files: ["/Users/me/My Work"] },
      {
        app: firefox.path,
        args: ["-new-window", "https://example.com/a?b=1"],
        newInstance: true,
      },
      { app: TERMINAL.path, files: ["/Users/me/code"] },
    ]);
  });

  it("places the window that took a file the app opened in it", async () => {
    const { os, desk, settle } = setup();
    const running = codeWindow({ title: "a.md", document: "/Users/me/a.md" });
    desk.windows = [running];
    desk.onLaunch = () => {
      running.title = "draft.md";
      running.document = "/Users/me/d/draft.md";
      return null;
    };
    const r = await settle(
      os.openMode(
        mode({
          monitorId: "1",
          rect: HALF_LEFT,
          open: { kind: "app", app: "code", path: "~/d/draft.md" },
        }),
      ),
    );
    expect(r).toMatchObject({ ok: true, value: [{ result: { ok: true } }] });
    expect(desk.launches).toEqual([{ app: CODE_APP.path, files: ["/Users/me/d/draft.md"] }]);
    expect(running.rect).toEqual(HALF_LEFT);
    expect(desk.ops().filter((op) => op === "windows")).toHaveLength(3);
  });

  it("places the browser's front window when it opened the page in a tab", async () => {
    const { os, desk, settle } = setup({ runningMs: 2000 });
    desk.browser = safari;
    const running = rawWindow({ app: "Safari", bundleId: safari.bundleId });
    desk.windows = [running];
    const r = await settle(
      os.openMode(
        mode({ monitorId: "1", rect: HALF_LEFT, open: { kind: "url", url: "https://x.test" } }),
      ),
    );
    expect(r).toMatchObject({ ok: true, value: [{ result: { ok: true } }] });
    expect(desk.launches).toEqual([{ app: safari.path, url: "https://x.test/" }]);
    expect(running.rect).toEqual(HALF_LEFT);
  });

  it("waits for the app macOS picked when there is no default browser", async () => {
    const { os, desk, settle } = setup();
    const page = rawWindow({ app: "Safari", bundleId: safari.bundleId, pid: 600 });
    const other = rawWindow({ app: "Mail", bundleId: "com.apple.mail", pid: 700 });
    desk.onLaunch = () => {
      // Another app opens a window meanwhile.
      desk.windows.unshift(other);
      return { window: page, afterListings: 2 };
    };
    const r = await settle(
      os.openMode(
        mode({ monitorId: "1", rect: HALF_LEFT, open: { kind: "url", url: "https://x.test" } }),
      ),
    );
    expect(r).toMatchObject({ ok: true, value: [{ result: { ok: true } }] });
    expect(desk.launches).toEqual([{ url: "https://x.test/" }]);
    expect(page.rect).toEqual(HALF_LEFT);
    expect(other.rect).not.toEqual(HALF_LEFT);
    const listings = desk.requests.filter((q) => q.op === "windows").map((q) => q.args);
    expect(listings[0]).toEqual({ bundles: [] });
    expect(listings[1]).toEqual({ bundles: ["com.apple.safari"] });
  });

  it("says so when no window appears", async () => {
    const { os, desk, settle } = setup({ launchMs: 3000 });
    const r = await settle(
      os.openMode(mode({ monitorId: "1", rect: HALF_LEFT, open: { kind: "app", app: "code" } })),
    );
    expect(r).toEqual({
      ok: true,
      value: [
        {
          index: 0,
          result: {
            ok: false,
            reason: "failed",
            message: "It started, but no window appeared within 3 seconds to place.",
          },
        },
      ],
    });
    expect(desk.launches).toHaveLength(1);
  });

  it("places a new window again when the app moves it while starting", async () => {
    const { os, desk, settle } = setup();
    const opened = codeWindow();
    desk.onLaunch = () => ({ window: opened, afterListings: 1 });
    let restored = false;
    desk.afterPlace = (w) => {
      if (restored) return;
      restored = true;
      // The app puts back the size it had last time.
      w.rect = { x: 200, y: 150, width: 1200, height: 800 };
    };
    await settle(
      os.openMode(mode({ monitorId: "1", rect: HALF_LEFT, open: { kind: "app", app: "code" } })),
    );
    expect(desk.ops().filter((op) => op === "place")).toHaveLength(2);
    expect(opened.rect).toEqual(HALF_LEFT);
  });

  it("rounds a zone to whole points", async () => {
    const { os, desk, settle } = setup();
    const w = codeWindow();
    desk.windows = [w];
    await settle(
      os.openMode(
        mode({
          monitorId: "1",
          rect: { x: 0, y: 25, width: 479.67, height: 400.5 },
          open: { kind: "app", app: "code" },
        }),
      ),
    );
    expect(w.rect).toEqual({ x: 0, y: 25, width: 480, height: 401 });
  });

  it("asks for Accessibility access once, and says where to turn it on", async () => {
    const { os, desk, settle } = setup();
    desk.trusted = false;
    desk.windows = [codeWindow(), finderWindow("/Users/me/Work")];
    const r = await settle(
      os.openMode(
        mode(
          { monitorId: "1", rect: HALF_LEFT, open: { kind: "app", app: "code" } },
          { monitorId: "1", rect: HALF_LEFT, open: { kind: "app", app: "finder" } },
        ),
      ),
    );
    expect(r.ok && r.value.map((p) => p.result)).toEqual([
      { ok: false, reason: "failed", message: ACCESS_MESSAGE },
      { ok: false, reason: "failed", message: ACCESS_MESSAGE },
    ]);
    expect(ACCESS_MESSAGE).toContain("Privacy & Security, Accessibility");
    expect(desk.ops().filter((op) => op === "access")).toHaveLength(1);
  });

  it("explains what went wrong with each placement and carries on with the next", async () => {
    const { os, desk, settle } = setup();
    const full = codeWindow({ fullscreen: true });
    desk.windows = [full];
    const r = await settle(
      os.openMode(
        mode(
          { monitorId: "1", rect: HALF_LEFT, open: { kind: "app", app: "code" } },
          { monitorId: "9", rect: HALF_LEFT, open: { kind: "app", app: "code" } },
          { monitorId: "1", rect: HALF_LEFT, desktop: 1, open: { kind: "app", app: "code" } },
          { monitorId: "1", rect: HALF_LEFT, open: { kind: "deskos", view: "home" } },
          { monitorId: "1", rect: HALF_LEFT, open: { kind: "app", app: "Nope" } },
          { monitorId: "1", rect: HALF_LEFT, open: { kind: "app", app: "apps/Nope.app" } },
          { monitorId: "1", rect: HALF_LEFT, open: { kind: "folder", path: "relative" } },
          { monitorId: "1", rect: HALF_LEFT, open: { kind: "url", url: "file:///etc" } },
        ),
      ),
    );
    expect(r.ok && r.value.map((p) => p.result)).toEqual([
      {
        ok: false,
        reason: "failed",
        message: "That window is in full screen. Leave full screen, then open the mode again.",
      },
      { ok: false, reason: "failed", message: "Monitor 9 is not connected." },
      {
        ok: false,
        reason: "unsupported",
        message: "virtual desktops (Spaces) is not supported on mac",
      },
      {
        ok: false,
        reason: "unsupported",
        message: "opening DeskOS views from a mode is not supported on mac",
      },
      {
        ok: false,
        reason: "failed",
        message:
          "Nope was not found. Use its name as it appears in Applications, like Visual Studio Code, or the full path to the app.",
      },
      {
        ok: false,
        reason: "failed",
        message:
          "apps/Nope.app was not found. Use its name as it appears in Applications, like Visual Studio Code, or the full path to the app.",
      },
      {
        ok: false,
        reason: "failed",
        message: "A folder needs a full path, like ~/notes or /Users/you/notes: relative",
      },
      { ok: false, reason: "failed", message: "Not a web address: file:///etc" },
    ]);
    expect(desk.launches).toEqual([]);
    expect(desk.ops().filter((op) => op === "findApp")).toEqual(["findApp", "findApp"]);
  });

  it("says what an app would not let it do", async () => {
    const { os, desk, settle } = setup();
    const w = codeWindow();
    desk.windows = [w];
    const once = (code: string) => {
      desk.failNext("place", { error: "no", code });
      return settle(
        os.openMode(mode({ monitorId: "1", rect: HALF_LEFT, open: { kind: "app", app: "code" } })),
      );
    };
    const results = [];
    for (const code of ["fixed", "busy", "gone"]) {
      const r = await once(code);
      results.push(r.ok ? r.value[0]?.result : r);
    }
    expect(results).toEqual([
      { ok: false, reason: "failed", message: "This app does not let DeskOS move its window." },
      {
        ok: false,
        reason: "failed",
        message: "The app did not answer in time. Open the mode again in a moment.",
      },
      { ok: false, reason: "failed", message: "The window closed before it could be placed." },
    ]);
  });

  it("reports a launch macOS refused", async () => {
    const { os, desk, settle } = setup();
    desk.failNext("launch", {
      error: "The application cannot be opened for an unexpected reason.",
      code: "launch",
      native: -10827,
    });
    const r = await settle(
      os.openMode(
        mode({ monitorId: "1", rect: HALF_LEFT, open: { kind: "folder", path: "~/Missing" } }),
      ),
    );
    expect(r.ok && r.value[0]?.result).toEqual({
      ok: false,
      reason: "failed",
      message:
        "Could not open /Users/me/Missing: The application cannot be opened for an unexpected reason.",
    });
  });

  it("checks the mode before starting anything", async () => {
    const { os, desk } = setup();
    expect(await os.openMode({ id: "work", placements: [] })).toEqual({ ok: true, value: [] });
    const broken = { id: "", placements: [{ nonsense: true }] } as unknown as ResolvedMode;
    expect(await os.openMode(broken)).toEqual({
      ok: false,
      reason: "failed",
      message: "That mode is not valid.",
    });
    expect(desk.processes).toHaveLength(0);
  });

  it("runs one mode at a time, so launches cannot take each other's windows", async () => {
    const { os, desk, settle } = setup();
    desk.onLaunch = () => ({ window: codeWindow(), afterListings: 1 });
    const m = mode({
      monitorId: "1",
      rect: HALF_LEFT,
      open: { kind: "app", app: "/Applications/Visual Studio Code.app", path: "/Users/me/a.txt" },
    });
    desk.apps["/applications/visual studio code.app"] = CODE_APP;
    const both = Promise.all([os.openMode(m), os.openMode({ ...m, id: "other" })]);
    const [a, b] = await settle(both);
    expect(a.ok && b.ok).toBe(true);
    const ops = desk.ops();
    expect(ops.indexOf("monitors", 1)).toBeGreaterThan(ops.indexOf("place"));
  });
});
