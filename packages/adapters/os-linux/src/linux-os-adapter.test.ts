import type { ResolvedMode } from "@deskos/core";
import { FakeClock } from "@deskos/testkit";
import { describe, expect, it } from "vitest";
import {
  CODE,
  FakeLinuxDesk,
  FILES,
  FIREFOX,
  MONITOR_1,
  MONITOR_2,
  rawWindow,
} from "./fake-desk.ts";
import { ALT, CONTROL, SHIFT } from "./keys.ts";
import { LinuxOsAdapter, type LinuxTiming, sessionOf } from "./linux-os-adapter.ts";

const HOME = "/home/me";
const X11_ENV = { DISPLAY: ":0", PATH: "/usr/local/bin:/usr/bin", HOME };
const HALF_LEFT = { x: 0, y: 32, width: 960, height: 1048 };

function setup(env: Record<string, string> = X11_ENV, timing: Partial<LinuxTiming> = {}) {
  const desk = new FakeLinuxDesk();
  const clock = new FakeClock();
  const errors: string[] = [];
  const notes: [string, string][] = [];
  desk.system.entries = [CODE, FILES, FIREFOX];
  const os = new LinuxOsAdapter({
    configDir: "/home/me/.config/deskos",
    home: HOME,
    env,
    clock,
    spawnHelper: desk.spawn,
    system: desk.system,
    timing,
    notifier: async (title, body) => {
      if (title === "fail") throw new Error("notify-send said no");
      notes.push([title, body]);
    },
    onError: (err) => errors.push(err instanceof Error ? err.message : String(err)),
  });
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

describe("sessionOf", () => {
  it("tells X11 from Wayland and from no graphical session", () => {
    expect(sessionOf({ DISPLAY: ":0" })).toBe("x11");
    expect(sessionOf({ DISPLAY: ":0", XDG_SESSION_TYPE: "x11" })).toBe("x11");
    expect(sessionOf({ WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" })).toBe("wayland");
    expect(sessionOf({ XDG_SESSION_TYPE: "wayland" })).toBe("wayland");
    expect(sessionOf({})).toBe("none");
    expect(sessionOf({ DISPLAY: "" })).toBe("none");
  });
});

describe("LinuxOsAdapter: what each session can do", () => {
  it("does everything on X11, without starting anything to say so", () => {
    const { os, desk } = setup();
    expect(os.platform).toBe("linux");
    expect(os.session).toBe("x11");
    expect(os.configDir()).toBe("/home/me/.config/deskos");
    expect(os.capabilities()).toEqual({
      hotkeys: true,
      windowLayout: true,
      virtualDesktops: true,
      monitors: true,
      notifications: true,
      focusWindow: true,
      windowList: true,
    });
    expect(desk.processes).toHaveLength(0);
  });

  it("on Wayland lists screens through XWayland and shows notifications, nothing more", async () => {
    const { os, desk, notes } = setup({ WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0", HOME });
    expect(os.capabilities()).toEqual({
      hotkeys: false,
      windowLayout: false,
      virtualDesktops: false,
      monitors: true,
      notifications: true,
      focusWindow: false,
      windowList: false,
    });
    const unsupported = (what: string) => ({
      ok: false,
      reason: "unsupported",
      message: `${what} on Wayland is not supported on linux`,
    });
    expect(await os.registerHotkey("Ctrl+Alt+1", () => {})).toMatchObject(
      unsupported("global hotkeys"),
    );
    expect(
      await os.openMode(
        mode({ monitorId: "eDP-1", rect: HALF_LEFT, open: { kind: "app", app: "code" } }),
      ),
    ).toMatchObject(unsupported("arranging windows"));
    expect(await os.listWindows()).toMatchObject(unsupported("listing windows"));
    expect(await os.focusWindow({ id: "1" })).toMatchObject(unsupported("focusing windows"));
    expect(desk.processes).toHaveLength(0);
    expect(await os.listMonitors()).toMatchObject({ ok: true });
    expect(await os.notify({ title: "Done" })).toEqual({ ok: true, value: undefined });
    expect(notes).toEqual([["Done", ""]]);
  });

  it("without a graphical session says so for everything", async () => {
    const { os, desk } = setup({ HOME });
    expect(Object.values(os.capabilities()).every((v) => v === false)).toBe(true);
    expect(await os.listMonitors()).toMatchObject({
      ok: false,
      reason: "unsupported",
      message: "listing monitors without a graphical session is not supported on linux",
    });
    expect(await os.notify({ title: "Done" })).toMatchObject({ ok: false, reason: "unsupported" });
    const sub = os.onMonitorsChanged(() => {});
    sub.dispose();
    expect(desk.processes).toHaveLength(0);
  });
});

describe("LinuxOsAdapter: the desk on X11", () => {
  it("lists screens, the one marked primary first in line", async () => {
    const { os, desk } = setup();
    desk.monitors = [MONITOR_2, { ...MONITOR_1, primary: false }];
    const r = await os.listMonitors();
    expect(r.ok && r.value.map((m) => [m.id, m.primary])).toEqual([
      ["DP-1", false],
      ["eDP-1", true],
    ]);
    desk.monitors = [];
    expect(await os.listMonitors()).toMatchObject({ ok: false, message: "No monitor was found." });
  });

  it("lists the app windows on this desktop, named the way the menu names them", async () => {
    const { os, desk } = setup();
    desk.desktop = 1;
    desk.windows = [
      rawWindow({ id: 11, title: "plan.md - Visual Studio Code", desktop: 1 }),
      rawWindow({ id: 12, desktop: 0, viewable: false }),
      rawWindow({ id: 13, types: ["_NET_WM_WINDOW_TYPE_DOCK"], desktop: -1 }),
      rawWindow({
        id: 14,
        wmClass: ["org.gnome.Nautilus", "Org.gnome.Nautilus"],
        desktop: -1,
        title: "Work",
      }),
    ];
    const r = await os.listWindows();
    expect(r.ok && r.value.map((w) => [w.id, w.app, w.title])).toEqual([
      ["11", "Visual Studio Code", "plan.md - Visual Studio Code"],
      ["14", "Files", "Work"],
    ]);
  });

  it("focuses a window by the id it listed", async () => {
    const { os, desk } = setup();
    desk.windows = [rawWindow({ id: 31 })];
    expect(await os.focusWindow({ id: "31" })).toEqual({ ok: true, value: undefined });
    expect(await os.focusWindow({ id: "32" })).toMatchObject({ message: "That window is closed." });
    for (const id of ["x31", "0", "-1", "1.5"]) {
      expect(await os.focusWindow({ id }), id).toMatchObject({ message: "No such window." });
    }
  });

  it("shows notifications, and says why one failed", async () => {
    const { os, notes } = setup();
    expect(await os.notify({ title: "Build done", body: "All green" })).toMatchObject({ ok: true });
    expect(notes).toEqual([["Build done", "All green"]]);
    expect(await os.notify({ title: "fail" })).toEqual({
      ok: false,
      reason: "failed",
      message: "notify-send said no",
    });
    expect(await os.notify({ title: "" })).toMatchObject({ ok: false });
  });

  it("binds a hotkey, runs it on a press, and frees it once", async () => {
    const { os, desk, clock } = setup();
    let hits = 0;
    const r = await os.registerHotkey("Ctrl+Alt+Shift+F24", () => hits++);
    if (!r.ok) throw new Error(r.message);
    expect([...desk.hotkeys.values()]).toEqual([
      { modifiers: CONTROL | ALT | SHIFT, keysym: 0xffd5 },
    ]);
    const [id] = desk.hotkeys.keys();
    desk.press(id ?? 0);
    expect(hits).toBe(1);
    desk.taken.add(`${CONTROL | ALT}:${0x6b}`);
    expect(await os.registerHotkey("Ctrl+Alt+K", () => {})).toEqual({
      ok: false,
      reason: "failed",
      message: "Ctrl+Alt+K is already used by another program or the desktop.",
    });
    r.value.dispose();
    r.value.dispose();
    await clock.tick(0);
    expect(desk.ops().filter((op) => op === "unregisterHotkey")).toHaveLength(1);
    expect(desk.hotkeys.size).toBe(0);
  });

  it("answers failed, never throwing, when the helper cannot start", async () => {
    const { os, desk } = setup();
    desk.start = { stderr: "Cannot open the X display :0.\n", exitCode: 4 };
    expect(await os.listMonitors()).toEqual({
      ok: false,
      reason: "failed",
      message:
        "DeskOS could not reach the X display. It arranges windows only in a graphical session (X11).",
    });
  });
});

describe("LinuxOsAdapter: opening a mode", () => {
  it("starts the app from its desktop entry, waits for its window, and places it (F2 AC1)", async () => {
    const { os, desk, settle } = setup();
    const opened = rawWindow({ pid: 900, title: "Visual Studio Code" });
    desk.onStart = (l) => (l.command === "/usr/share/code/code" ? { window: opened } : null);
    const r = await settle(
      os.openMode(
        mode({ monitorId: "eDP-1", rect: HALF_LEFT, open: { kind: "app", app: "code" } }),
      ),
    );
    expect(r).toEqual({ ok: true, value: [{ index: 0, result: { ok: true, value: undefined } }] });
    expect(desk.system.started.map((s) => [s.command, s.args])).toEqual([
      ["/usr/share/code/code", []],
    ]);
    expect(desk.system.started[0]?.env).toEqual({
      DISPLAY: ":0",
      PATH: "/usr/local/bin:/usr/bin",
      HOME,
    });
    expect(desk.requests.find((q) => q.op === "place")?.args).toEqual({
      window: opened.id,
      rect: HALF_LEFT,
      maximize: false,
      raise: true,
      desktop: 0,
    });
    expect(opened.rect).toEqual(HALF_LEFT);
  });

  it("moves the window it opened before instead of opening another (F2 AC4)", async () => {
    const { os, desk, settle } = setup();
    const opened = rawWindow({ pid: 901, wmClass: ["Navigator", "firefox"], title: "x.test" });
    desk.onStart = () => ({ window: opened, afterListings: 1 });
    const m = mode({
      monitorId: "eDP-1",
      rect: HALF_LEFT,
      open: { kind: "url", url: "https://x.test" },
    });
    await settle(os.openMode(m));
    expect(desk.system.started.map((s) => s.args)).toEqual([["-new-window", "https://x.test/"]]);
    opened.rect = { x: 500, y: 500, width: 300, height: 300 };
    expect(await settle(os.openMode(m))).toMatchObject({ ok: true });
    expect(desk.system.started).toHaveLength(1);
    expect(opened.rect).toEqual(HALF_LEFT);
  });

  it("maximizes a window that fills the work area, and puts it on the desktop asked for", async () => {
    const { os, desk, settle } = setup();
    desk.desktop = 1;
    const opened = rawWindow({ pid: 900, desktop: 1 });
    desk.onStart = () => ({ window: opened });
    const r = await settle(
      os.openMode(
        mode({
          monitorId: "eDP-1",
          rect: MONITOR_1.workArea,
          desktop: 2,
          open: { kind: "app", app: "Visual Studio Code" },
        }),
      ),
    );
    expect(r).toMatchObject({ ok: true, value: [{ result: { ok: true } }] });
    expect(desk.requests.find((q) => q.op === "place")?.args).toMatchObject({
      maximize: true,
      desktop: 3,
    });
    expect(opened.desktop).toBe(3);
  });

  it("says what went wrong for each window, and goes on with the rest", async () => {
    const { os, desk, settle } = setup(X11_ENV, { launchMs: 2000 });
    desk.onStart = () => null;
    const r = await settle(
      os.openMode(
        mode(
          { monitorId: "HDMI-9", rect: HALF_LEFT, open: { kind: "app", app: "code" } },
          { monitorId: "eDP-1", rect: HALF_LEFT, open: { kind: "app", app: "Photoshop" } },
          { monitorId: "eDP-1", rect: HALF_LEFT, open: { kind: "folder", path: "Work" } },
          { monitorId: "eDP-1", rect: HALF_LEFT, open: { kind: "deskos", view: "inbox" } },
          { monitorId: "eDP-1", rect: HALF_LEFT, open: { kind: "app", app: "code" } },
        ),
      ),
    );
    expect(r.ok && r.value.map((p) => (p.result.ok ? "ok" : p.result.message))).toEqual([
      "Monitor HDMI-9 is not connected.",
      "Photoshop was not found. Use its name from the applications menu, like Visual Studio Code, a command like code, or the full path to the program.",
      "A folder needs a full path, like ~/notes or /home/you/notes: Work",
      "opening DeskOS views from a mode is not supported on linux",
      "It started, but no window appeared within 2 seconds to place.",
    ]);
  });
});
