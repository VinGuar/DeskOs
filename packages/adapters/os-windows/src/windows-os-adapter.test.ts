import { monitorSchema, type ResolvedMode, windowInfoSchema } from "@deskos/core";
import { FakeClock } from "@deskos/testkit";
import { describe, expect, it } from "vitest";
import { FakeWindowsDesk, MONITOR_1, MONITOR_2, rawWindow } from "./fake-desk.ts";
import {
  toastTag,
  WindowsOsAdapter,
  type WindowsTiming,
  windowsLabel,
} from "./windows-os-adapter.ts";

const HALF_LEFT = { x: 0, y: 0, width: 960, height: 1040 };

function setup(timing: Partial<WindowsTiming> = {}) {
  const desk = new FakeWindowsDesk();
  const clock = new FakeClock();
  const errors: string[] = [];
  const os = new WindowsOsAdapter({
    configDir: "C:\\Users\\me\\AppData\\Roaming\\DeskOS",
    home: "C:\\Users\\me",
    clock,
    spawnHelper: desk.spawn,
    timing,
    onError: (err) => errors.push(err instanceof Error ? err.message : String(err)),
  });
  /** Runs a call while time passes, the way the real clock would. */
  const settle = async <T>(p: Promise<T>, ms = 60_000): Promise<T> => {
    await clock.tick(ms);
    return p;
  };
  return { desk, clock, os, errors, settle };
}

function mode(...placements: ResolvedMode["placements"]): ResolvedMode {
  return { id: "work", placements };
}

const code = {
  name: "Visual Studio Code",
  id: "Microsoft.VisualStudioCode",
  exe: "C:\\VS\\Code.exe",
};

describe("WindowsOsAdapter: the desk", () => {
  it("says what it can do without starting anything", () => {
    const { os, desk } = setup();
    expect(os.platform).toBe("windows");
    expect(os.configDir()).toBe("C:\\Users\\me\\AppData\\Roaming\\DeskOS");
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

  it("lists monitors with their scale", async () => {
    const { os, desk } = setup();
    desk.monitors = [MONITOR_1, MONITOR_2];
    const r = await os.listMonitors();
    expect(r).toEqual({
      ok: true,
      value: [
        {
          id: MONITOR_1.id,
          primary: true,
          bounds: MONITOR_1.bounds,
          workArea: MONITOR_1.workArea,
          scale: 1,
        },
        {
          id: MONITOR_2.id,
          primary: false,
          bounds: MONITOR_2.bounds,
          workArea: MONITOR_2.workArea,
          scale: 1.5,
        },
      ],
    });
    if (r.ok) for (const m of r.value) expect(monitorSchema.safeParse(m).success).toBe(true);
    desk.monitors = [];
    expect(await os.listMonitors()).toEqual({
      ok: false,
      reason: "failed",
      message: "No monitor was found.",
    });
  });

  it("lists the windows people work in, with folders and Start menu names", async () => {
    const { os, desk } = setup();
    desk.apps = [code, { name: "File Explorer", id: "Microsoft.Windows.Explorer" }];
    const editor = rawWindow({
      hwnd: 11,
      title: "notes.md - Visual Studio Code",
      process: "Code",
      exe: "C:\\VS\\Code.exe",
    });
    const files = rawWindow({
      hwnd: 12,
      title: "Work",
      process: "explorer",
      exe: "C:\\Windows\\explorer.exe",
      folder: "C:\\Work",
    });
    desk.windows = [
      rawWindow({ className: "Shell_TrayWnd" }),
      editor,
      rawWindow({ cloaked: true }),
      rawWindow({ minimized: true }),
      files,
    ];
    const r = await os.listWindows();
    expect(r.ok && r.value.map((w) => [w.id, w.app, w.open])).toEqual([
      ["11", "Visual Studio Code", undefined],
      ["12", "File Explorer", { kind: "folder", path: "C:\\Work" }],
    ]);
    if (r.ok) for (const w of r.value) expect(windowInfoSchema.safeParse(w).success).toBe(true);
    expect(desk.requests.find((q) => q.op === "windows")?.args).toEqual({ folders: true });
  });

  it("focuses a window by the id it listed", async () => {
    const { os, desk } = setup();
    desk.windows = [rawWindow({ hwnd: 31 })];
    expect(await os.focusWindow({ id: "31" })).toEqual({ ok: true, value: undefined });
    expect(await os.focusWindow({ id: "32" })).toMatchObject({
      ok: false,
      message: "That window is closed.",
    });
    expect(await os.focusWindow({ id: "x31" })).toMatchObject({
      ok: false,
      message: "No such window.",
    });
    expect(desk.requests.filter((q) => q.op === "focus")).toHaveLength(2);
  });

  it("shows notifications, with a short stable tag", async () => {
    const { os, desk } = setup();
    expect(await os.notify({ title: "Build done", body: "All green", tag: "job/123" })).toEqual({
      ok: true,
      value: undefined,
    });
    expect(desk.toasts).toEqual([
      { title: "Build done", body: "All green", tag: toastTag("job/123") },
    ]);
    expect(toastTag("job/123")).toMatch(/^[0-9a-f]{16}$/);
    expect(await os.notify({ title: "" })).toMatchObject({ ok: false });
    expect(desk.toasts).toHaveLength(1);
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
    sub.dispose();
    desk.helper.emit('{"event":"displays"}');
    await clock.tick(500);
    expect(seen).toEqual([2]);
  });

  it("answers failed, never throwing, when the helper cannot start", async () => {
    const { os, desk } = setup();
    desk.startMode = "constrained";
    const r = await os.listMonitors();
    expect(r).toMatchObject({ ok: false, reason: "failed" });
    expect(!r.ok && r.message).toMatch(/Constrained Language mode/);
    expect(await os.registerHotkey("Ctrl+Alt+1", () => {})).toMatchObject({
      ok: false,
      message: expect.stringMatching(/^Could not register Ctrl\+Alt\+1: PowerShell is locked/),
    });
    expect(await os.listWindows()).toMatchObject({ ok: false });
  });

  it("starts a fresh helper after one got stuck", async () => {
    const { os, desk, settle } = setup({ requestMs: 1000 });
    desk.failNext("windows", "hang");
    expect(await settle(os.listWindows(), 1000)).toMatchObject({
      ok: false,
      message: "The Windows helper did not answer in time (windows).",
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

describe("WindowsOsAdapter: hotkeys", () => {
  it("binds by normalized combo, runs the callback on a press, and unbinds once", async () => {
    const { os, desk, clock } = setup();
    let hits = 0;
    const r = await os.registerHotkey("alt+ctrl+1", () => hits++);
    if (!r.ok) throw new Error(r.message);
    expect([...desk.hotkeys.values()]).toEqual([{ modifiers: 0x3, vk: 0x31 }]);
    const [id] = desk.hotkeys.keys();
    desk.press(id ?? 0);
    expect(hits).toBe(1);
    expect(await os.registerHotkey("Ctrl+Alt+1", () => {})).toEqual({
      ok: false,
      reason: "failed",
      message: "Ctrl+Alt+1 is already registered",
    });
    r.value.dispose();
    r.value.dispose();
    await clock.tick(0);
    expect(desk.ops().filter((op) => op === "unregisterHotkey")).toHaveLength(1);
    expect(desk.hotkeys.size).toBe(0);
    desk.press(id ?? 0);
    expect(hits).toBe(1);
  });

  it("refuses combos parseHotkey refuses, and ones Windows or another app holds", async () => {
    const { os, desk } = setup();
    expect(await os.registerHotkey("J", () => {})).toMatchObject({ ok: false, reason: "failed" });
    expect(desk.processes).toHaveLength(0);
    desk.taken.add(`${0x2 | 0x1}:${0x32}`);
    expect(await os.registerHotkey("Ctrl+Alt+2", () => {})).toEqual({
      ok: false,
      reason: "failed",
      message: "Ctrl+Alt+2 is already used by Windows or another app.",
    });
  });

  it("names the Windows key the way Windows does", async () => {
    const { os, desk } = setup();
    desk.taken.add(`${0x8}:${0x4c}`);
    expect(await os.registerHotkey("Cmd+L", () => {})).toMatchObject({
      message: "Win+L is already used by Windows or another app.",
    });
    expect(windowsLabel("Ctrl+Alt+Meta+M")).toBe("Ctrl+Alt+Win+M");
  });

  it("does not bind the same combo twice when asked twice at once", async () => {
    const { os } = setup();
    const [a, b] = await Promise.all([
      os.registerHotkey("Ctrl+Alt+3", () => {}),
      os.registerHotkey("ctrl+alt+3", () => {}),
    ]);
    expect([a.ok, b.ok]).toEqual([true, false]);
  });

  it("restores hotkeys when the helper dies, backing off if it keeps dying", async () => {
    const { os, desk, clock, errors } = setup();
    let hits = 0;
    await os.registerHotkey("Ctrl+Alt+1", () => hits++);
    desk.helper.exit(1);
    await clock.tick(0);
    expect(errors).toEqual(["The Windows helper stopped; starting it again for the hotkeys."]);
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

  it("leaves a dead helper alone when no hotkey needs it", async () => {
    const { os, desk, clock } = setup();
    await os.listMonitors();
    desk.helper.exit(1);
    await clock.tick(120_000);
    expect(desk.processes).toHaveLength(1);
    expect(await os.listMonitors()).toMatchObject({ ok: true });
    expect(desk.processes).toHaveLength(2);
  });
});

describe("WindowsOsAdapter: opening a mode", () => {
  it("launches the app, waits for its window, and places it (F2 AC1)", async () => {
    const { os, desk, settle } = setup();
    desk.apps = [code];
    const opened = rawWindow({ process: "Code", title: "Visual Studio Code", pid: 300 });
    desk.onLaunch = (l) =>
      l.file === "C:\\VS\\Code.exe" ? { window: opened, afterListings: 3 } : null;
    const r = await settle(
      os.openMode(
        mode({ monitorId: MONITOR_1.id, rect: HALF_LEFT, open: { kind: "app", app: "code" } }),
      ),
    );
    expect(r).toEqual({ ok: true, value: [{ index: 0, result: { ok: true, value: undefined } }] });
    expect(desk.launches).toEqual([{ file: "C:\\VS\\Code.exe", params: "" }]);
    expect(desk.ops()).toEqual([
      "monitors",
      "apps",
      "windows",
      "launch",
      "windows",
      "windows",
      "windows",
      "place",
      "windows",
    ]);
    expect(desk.requests.find((q) => q.op === "place")?.args).toEqual({
      hwnd: opened.hwnd,
      rect: HALF_LEFT,
      maximize: false,
    });
    expect(opened.rect).toEqual(HALF_LEFT);
  });

  it("moves the same window instead of opening another when the mode runs again (F2 AC4)", async () => {
    const { os, desk, settle } = setup();
    desk.apps = [code];
    const opened = rawWindow({ process: "Code", pid: 300 });
    desk.onLaunch = () => ({ window: opened, afterListings: 1 });
    const m = mode({
      monitorId: MONITOR_1.id,
      rect: HALF_LEFT,
      open: { kind: "url", url: "https://x.test" },
    });
    desk.browser = {
      progId: "ChromeHTML",
      command: '"C:\\Chrome\\chrome.exe" --single-argument %1',
    };
    opened.process = "chrome";
    await settle(os.openMode(m));
    expect(desk.launches).toEqual([
      { file: "C:\\Chrome\\chrome.exe", params: "--new-window https://x.test/" },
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

  it("reuses a File Explorer window already on the folder, and maximizes a full-screen zone", async () => {
    const { os, desk, settle } = setup();
    const files = rawWindow({ process: "explorer", folder: "C:\\Users\\me\\Work" });
    desk.windows = [files];
    const r = await settle(
      os.openMode(
        mode({
          monitorId: MONITOR_1.id,
          rect: MONITOR_1.workArea,
          open: { kind: "folder", path: "~\\work\\" },
        }),
      ),
    );
    expect(r).toMatchObject({ ok: true, value: [{ result: { ok: true } }] });
    expect(desk.launches).toEqual([]);
    expect(desk.requests.find((q) => q.op === "place")?.args).toMatchObject({ maximize: true });
    expect(files.maximized).toBe(true);
  });

  it("opens folders, pages, and terminals in new windows", async () => {
    const { os, desk, settle } = setup();
    desk.browser = { progId: "FirefoxURL", command: "C:\\Firefox\\firefox.exe -osint -url %1" };
    desk.exes = { wt: "C:\\Program Files\\WindowsApps\\Terminal_1\\wt.exe" };
    desk.onLaunch = (l) => {
      const process =
        { "explorer.exe": "explorer", "wt.exe": "WindowsTerminal" }[l.file] ?? "firefox";
      return { window: rawWindow({ process }), afterListings: 1 };
    };
    const r = await settle(
      os.openMode(
        mode(
          {
            monitorId: MONITOR_1.id,
            rect: HALF_LEFT,
            open: { kind: "folder", path: "C:\\My Work" },
          },
          {
            monitorId: MONITOR_1.id,
            rect: HALF_LEFT,
            open: { kind: "url", url: "https://example.com/a?b=1" },
          },
          { monitorId: MONITOR_1.id, rect: HALF_LEFT, open: { kind: "terminal", cwd: "~\\code" } },
        ),
      ),
    );
    expect(r.ok && r.value.map((p) => p.result.ok)).toEqual([true, true, true]);
    expect(desk.launches).toEqual([
      { file: "explorer.exe", params: '"C:\\My Work"' },
      { file: "C:\\Firefox\\firefox.exe", params: "-new-window https://example.com/a?b=1" },
      { file: "wt.exe", params: "-w new -d C:\\Users\\me\\code" },
    ]);
  });

  it("places the running app's window when a one-instance app opens no new one", async () => {
    const { os, desk, settle } = setup({ runningMs: 2000 });
    desk.apps = [code];
    const running = rawWindow({ process: "Code", title: "notes.md - Visual Studio Code" });
    desk.windows = [running];
    desk.onLaunch = () => {
      running.title = "draft.md - Visual Studio Code";
      return null;
    };
    const r = await settle(
      os.openMode(
        mode({
          monitorId: MONITOR_1.id,
          rect: HALF_LEFT,
          open: { kind: "app", app: "code", path: "C:\\d\\draft.md" },
        }),
      ),
    );
    expect(r).toMatchObject({ ok: true, value: [{ result: { ok: true } }] });
    expect(desk.launches).toEqual([{ file: "C:\\VS\\Code.exe", params: "C:\\d\\draft.md" }]);
    expect(running.rect).toEqual(HALF_LEFT);
  });

  it("says so when no window appears", async () => {
    const { os, desk, settle } = setup({ launchMs: 3000 });
    desk.apps = [code];
    const r = await settle(
      os.openMode(
        mode({ monitorId: MONITOR_1.id, rect: HALF_LEFT, open: { kind: "app", app: "code" } }),
      ),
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
  });

  it("places a new window again when the app moves it while starting", async () => {
    const { os, desk, settle } = setup();
    desk.apps = [code];
    const opened = rawWindow({ process: "Code" });
    desk.onLaunch = () => ({ window: opened, afterListings: 1 });
    let restored = false;
    desk.afterPlace = (w) => {
      if (restored) return;
      restored = true;
      // The app puts back the size it had last time.
      w.rect = { x: 200, y: 150, width: 1200, height: 800 };
    };
    await settle(
      os.openMode(
        mode({ monitorId: MONITOR_1.id, rect: HALF_LEFT, open: { kind: "app", app: "code" } }),
      ),
    );
    expect(desk.ops().filter((op) => op === "place")).toHaveLength(2);
    expect(opened.rect).toEqual(HALF_LEFT);
  });

  it("explains what went wrong with each placement and carries on with the next", async () => {
    const { os, desk, settle } = setup();
    desk.apps = [code];
    const elevated = rawWindow({ process: "Code" });
    desk.windows = [elevated];
    desk.failNext("place", { error: "Access is denied.", native: 5 });
    const r = await settle(
      os.openMode(
        mode(
          { monitorId: MONITOR_1.id, rect: HALF_LEFT, open: { kind: "app", app: "code" } },
          { monitorId: "\\\\.\\DISPLAY9", rect: HALF_LEFT, open: { kind: "app", app: "code" } },
          {
            monitorId: MONITOR_1.id,
            rect: HALF_LEFT,
            desktop: 1,
            open: { kind: "app", app: "code" },
          },
          { monitorId: MONITOR_1.id, rect: HALF_LEFT, open: { kind: "deskos", view: "home" } },
          { monitorId: MONITOR_1.id, rect: HALF_LEFT, open: { kind: "app", app: "Nope" } },
          { monitorId: MONITOR_1.id, rect: HALF_LEFT, open: { kind: "folder", path: "relative" } },
        ),
      ),
    );
    expect(r.ok && r.value.map((p) => p.result)).toEqual([
      {
        ok: false,
        reason: "failed",
        message: "Windows did not let DeskOS move this window. It may be running as administrator.",
      },
      { ok: false, reason: "failed", message: "Monitor \\\\.\\DISPLAY9 is not connected." },
      { ok: false, reason: "unsupported", message: "virtual desktops is not supported on windows" },
      {
        ok: false,
        reason: "unsupported",
        message: "opening DeskOS views from a mode is not supported on windows",
      },
      {
        ok: false,
        reason: "failed",
        message:
          "Nope was not found. Use its name from the Start menu or the full path to its .exe.",
      },
      {
        ok: false,
        reason: "failed",
        message: "A folder needs a full path, like C:\\Users\\you\\notes: relative",
      },
    ]);
    expect(desk.launches).toEqual([]);
  });

  it("reports a launch Windows refused", async () => {
    const { os, desk, settle } = setup();
    desk.apps = [code];
    desk.failNext("launch", { error: "The system cannot find the file specified.", native: 2 });
    const r = await settle(
      os.openMode(
        mode({ monitorId: MONITOR_1.id, rect: HALF_LEFT, open: { kind: "app", app: "code" } }),
      ),
    );
    expect(r.ok && r.value[0]?.result).toEqual({
      ok: false,
      reason: "failed",
      message: "Could not start C:\\VS\\Code.exe: it was not found.",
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
    desk.apps = [code];
    desk.onLaunch = () => ({ window: rawWindow({ process: "Code" }), afterListings: 1 });
    const m = mode({
      monitorId: MONITOR_1.id,
      rect: HALF_LEFT,
      open: { kind: "app", app: "C:\\VS\\Code.exe", path: "C:\\a.txt" },
    });
    const both = Promise.all([os.openMode(m), os.openMode({ ...m, id: "other" })]);
    const [a, b] = await settle(both);
    expect(a.ok && b.ok).toBe(true);
    const ops = desk.ops();
    expect(ops.indexOf("monitors", 1)).toBeGreaterThan(ops.indexOf("place"));
  });
});
