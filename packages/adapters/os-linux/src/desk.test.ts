import { describe, expect, it } from "vitest";
import {
  appNameOf,
  entryOf,
  fillsWorkArea,
  isAppWindow,
  isShownAppWindow,
  matchesExpect,
  monitorOf,
  near,
  pickExisting,
  pickLaunched,
  pickRunning,
  pixels,
  placementKey,
  titleShowsFile,
  titleShowsFolder,
  toWindowInfo,
} from "./desk.ts";
import { CODE, entry, FILES, MONITOR_1, MONITOR_2, rawWindow } from "./fake-desk.ts";

const CODE_EXPECT = { classes: ["code"] };

describe("which windows count", () => {
  it("takes normal windows of a real size, also minimized or on another desktop", () => {
    expect(isAppWindow(rawWindow())).toBe(true);
    expect(isAppWindow(rawWindow({ types: [] }))).toBe(true);
    expect(isAppWindow(rawWindow({ viewable: false, desktop: 2 }))).toBe(true);
    expect(isAppWindow(rawWindow({ states: ["_NET_WM_STATE_HIDDEN"] }))).toBe(true);
  });

  it("leaves out docks, dialogs, taskbar-less, tiny, and unmapped bare windows", () => {
    expect(isAppWindow(rawWindow({ types: ["_NET_WM_WINDOW_TYPE_DOCK"] }))).toBe(false);
    expect(isAppWindow(rawWindow({ types: ["_NET_WM_WINDOW_TYPE_DIALOG"] }))).toBe(false);
    expect(isAppWindow(rawWindow({ states: ["_NET_WM_STATE_SKIP_TASKBAR"] }))).toBe(false);
    expect(isAppWindow(rawWindow({ rect: { x: 0, y: 0, width: 99, height: 600 } }))).toBe(false);
    expect(isAppWindow(rawWindow({ rect: { x: 0, y: 0, width: 800, height: 59 } }))).toBe(false);
    expect(isAppWindow(rawWindow({ managed: false, viewable: false }))).toBe(false);
  });

  it("shows only windows on this desktop (or all), not minimized", () => {
    expect(isShownAppWindow(rawWindow({ desktop: 1 }), 1)).toBe(true);
    expect(isShownAppWindow(rawWindow({ desktop: -1 }), 3)).toBe(true);
    expect(isShownAppWindow(rawWindow({ desktop: 0 }), 1)).toBe(false);
    expect(isShownAppWindow(rawWindow({ states: ["_NET_WM_STATE_HIDDEN"] }), 0)).toBe(false);
    expect(isShownAppWindow(rawWindow({ viewable: false }), 0)).toBe(false);
    expect(isShownAppWindow(rawWindow({ managed: false, desktop: 5 }), 0)).toBe(true);
  });

  it("matches the expected app by process or window class", () => {
    const w = rawWindow({ pid: 77, wmClass: ["Navigator", "firefox"] });
    expect(matchesExpect(w, { classes: ["firefox"] })).toBe(true);
    expect(matchesExpect(w, { classes: ["navigator"] })).toBe(true);
    expect(matchesExpect(w, { classes: ["chromium"] })).toBe(false);
    expect(matchesExpect(w, { classes: [] }, 77)).toBe(true);
    expect(matchesExpect(w, { classes: [] }, 78)).toBe(false);
  });
});

describe("titles", () => {
  it("finds the file in an editor's title", () => {
    expect(titleShowsFile("plan.md - notes - Visual Studio Code", "/home/me/notes/plan.md")).toBe(
      true,
    );
    expect(titleShowsFile("● PLAN.md", "/home/me/notes/plan.md")).toBe(true);
    expect(titleShowsFile("other.md", "/home/me/notes/plan.md")).toBe(false);
    expect(titleShowsFile("anything", "/")).toBe(false);
  });

  it("finds the folder in a file manager's title", () => {
    expect(titleShowsFolder("Work", "/home/me/Work")).toBe(true);
    expect(titleShowsFolder("/home/me/Work", "/home/me/Work")).toBe(true);
    expect(titleShowsFolder("Work - Dolphin", "/home/me/Work")).toBe(true);
    expect(titleShowsFolder("/home/me/Work - Thunar", "/home/me/Work")).toBe(true);
    expect(titleShowsFolder("Workshop", "/home/me/Work")).toBe(false);
    expect(titleShowsFolder("/", "/")).toBe(true);
    expect(titleShowsFolder("Home", "/")).toBe(false);
  });
});

describe("pickLaunched", () => {
  it("takes the newest new window of the app", () => {
    const old = rawWindow({ id: 1 });
    const newer = rawWindow({ id: 3 });
    const fresh = rawWindow({ id: 2 });
    const other = rawWindow({ id: 4, wmClass: ["xterm", "XTerm"], pid: 5 });
    const before = new Set([1]);
    expect(pickLaunched([other, newer, fresh, old], before, new Set(), CODE_EXPECT, 0, 0)).toBe(
      newer,
    );
    expect(pickLaunched([other, newer, fresh, old], before, new Set([3]), CODE_EXPECT, 0, 0)).toBe(
      fresh,
    );
  });

  it("takes a window by the started process, whatever its class", () => {
    const w = rawWindow({ id: 9, pid: 900, wmClass: ["odd", "Odd"] });
    expect(pickLaunched([w], new Set(), new Set(), CODE_EXPECT, 900, 0)).toBe(w);
  });

  it("takes an old window that now shows the file: the app opened it in a tab", () => {
    const old = rawWindow({ id: 1, title: "plan.md - Visual Studio Code" });
    const expect_ = { classes: ["code"], document: "/home/me/plan.md" };
    expect(pickLaunched([old], new Set([1]), new Set(), expect_, 0, 0)).toBe(old);
    old.title = "Visual Studio Code";
    expect(pickLaunched([old], new Set([1]), new Set(), expect_, 0, 0)).toBeNull();
  });

  it("takes any new window when it cannot know the app (xdg-open)", () => {
    const w = rawWindow({ id: 5, wmClass: ["nemo", "Nemo"] });
    expect(pickLaunched([w], new Set(), new Set(), { classes: [] }, 0, 0)).toBe(w);
    expect(pickLaunched([w], new Set([5]), new Set(), { classes: [] }, 0, 0)).toBeNull();
  });

  it("skips windows not on this desktop", () => {
    const w = rawWindow({ id: 6, desktop: 1, viewable: false });
    expect(pickLaunched([w], new Set(), new Set(), CODE_EXPECT, 0, 0)).toBeNull();
  });
});

describe("pickRunning", () => {
  it("takes the app's front window when no new one came", () => {
    const back = rawWindow({ id: 1 });
    const front = rawWindow({ id: 2 });
    expect(pickRunning([front, back], new Set(), CODE_EXPECT, 0)).toBe(front);
    expect(pickRunning([front, back], new Set([2]), CODE_EXPECT, 0)).toBe(back);
    expect(pickRunning([front], new Set(), { classes: [] }, 0)).toBeNull();
    expect(pickRunning([front], new Set(), { classes: ["xterm"] }, 0)).toBeNull();
  });
});

describe("pickExisting", () => {
  const app = { kind: "app" as const, app: "code" };

  it("takes the window this placement opened last time, if it is the same process", () => {
    const w = rawWindow({ id: 10, pid: 300, wmClass: ["xterm", "XTerm"] });
    const url = { kind: "url" as const, url: "https://x.test" };
    expect(pickExisting([w], new Set(), url, CODE_EXPECT, { id: 10, pid: 300 })).toBe(w);
    expect(pickExisting([w], new Set(), url, CODE_EXPECT, { id: 10, pid: 301 })).toBeNull();
    expect(pickExisting([w], new Set([10]), url, CODE_EXPECT, { id: 10, pid: 300 })).toBeNull();
    expect(pickExisting([w], new Set(), url, CODE_EXPECT, undefined)).toBeNull();
  });

  it("takes a file manager window on the same folder", () => {
    const files = rawWindow({
      id: 11,
      wmClass: ["org.gnome.Nautilus", "Org.gnome.Nautilus"],
      title: "Work",
    });
    const folder = { kind: "folder" as const, path: "/home/me/Work" };
    const expect_ = { classes: ["org.gnome.nautilus", "nautilus"], document: "/home/me/Work" };
    expect(pickExisting([files], new Set(), folder, expect_, undefined)).toBe(files);
    files.title = "Downloads";
    expect(pickExisting([files], new Set(), folder, expect_, undefined)).toBeNull();
    expect(
      pickExisting(
        [files],
        new Set(),
        folder,
        { classes: [], document: "/home/me/Downloads" },
        undefined,
      ),
    ).toBeNull();
  });

  it("takes the app's window, the one naming the file when there is one", () => {
    const a = rawWindow({ id: 12, title: "a.md - Visual Studio Code" });
    const b = rawWindow({ id: 13, title: "b.md - Visual Studio Code" });
    expect(pickExisting([a, b], new Set(), app, CODE_EXPECT, undefined)).toBe(a);
    expect(
      pickExisting([a, b], new Set(), app, { classes: ["code"], document: "/x/b.md" }, undefined),
    ).toBe(b);
    expect(
      pickExisting([a, b], new Set(), app, { classes: ["code"], document: "/x/c.md" }, undefined),
    ).toBeNull();
    expect(pickExisting([a], new Set(), app, { classes: [] }, undefined)).toBeNull();
  });

  it("never reuses a terminal it did not open", () => {
    const t = rawWindow({ id: 14, wmClass: ["gnome-terminal-server", "Gnome-terminal"] });
    const terminal = { kind: "terminal" as const, cwd: "~" };
    expect(
      pickExisting([t], new Set(), terminal, { classes: ["gnome-terminal-server"] }, undefined),
    ).toBeNull();
  });
});

describe("screens", () => {
  it("finds the screen by the window's center, else by the most overlap", () => {
    const monitors = [MONITOR_1, MONITOR_2];
    expect(monitorOf({ x: 100, y: 100, width: 800, height: 600 }, monitors)).toBe(MONITOR_1);
    expect(monitorOf({ x: 1800, y: 100, width: 800, height: 600 }, monitors)).toBe(MONITOR_2);
    expect(monitorOf({ x: 1000, y: 1000, width: 1000, height: 300 }, monitors)).toBe(MONITOR_1);
    expect(monitorOf({ x: 9000, y: 9000, width: 10, height: 10 }, monitors)).toBeNull();
  });
});

describe("naming windows", () => {
  const hidden = entry({
    id: "code-url-handler",
    name: "Code URL Handler",
    exec: ["code"],
    noDisplay: true,
    startupWMClass: "Code",
  });

  it("finds the entry by window class, preferring the one the menu shows", () => {
    expect(entryOf(rawWindow(), [hidden, CODE])).toBe(CODE);
    expect(entryOf(rawWindow(), [hidden])).toBe(hidden);
    expect(entryOf(rawWindow({ wmClass: ["", ""] }), [CODE])).toBeNull();
    expect(entryOf(rawWindow({ wmClass: ["nautilus", "Org.gnome.Nautilus"] }), [CODE, FILES])).toBe(
      FILES,
    );
  });

  it("names the app by its menu name, else its class, else its program", () => {
    expect(appNameOf(rawWindow(), [CODE])).toBe("Visual Studio Code");
    expect(appNameOf(rawWindow({ wmClass: ["gimp", "Gimp"] }), [CODE])).toBe("Gimp");
    expect(appNameOf(rawWindow({ wmClass: ["gimp", ""] }), [])).toBe("gimp");
    expect(appNameOf(rawWindow({ wmClass: ["", ""], exe: "/opt/tool/bin/tool" }), [])).toBe("tool");
    expect(appNameOf(rawWindow({ wmClass: ["", ""], exe: "" }), [])).toBe("Unknown app");
  });

  it("reads a window back for a mode, without its title when it has none", () => {
    expect(toWindowInfo(rawWindow({ id: 42, title: " plan.md " }), [MONITOR_1], [CODE])).toEqual({
      id: "42",
      app: "Visual Studio Code",
      title: "plan.md",
      monitorId: "eDP-1",
      rect: { x: 100, y: 100, width: 800, height: 600 },
    });
    expect(toWindowInfo(rawWindow({ title: "" }), [MONITOR_1], [])).not.toHaveProperty("title");
    expect(
      toWindowInfo(rawWindow({ rect: { x: 9000, y: 0, width: 10, height: 10 } }), [MONITOR_1], []),
    ).toBeNull();
  });
});

describe("geometry", () => {
  it("allows a few pixels either way", () => {
    const r = { x: 0, y: 32, width: 960, height: 1048 };
    expect(near(r, { x: 3, y: 30, width: 958, height: 1052 })).toBe(true);
    expect(near(r, { x: 5, y: 32, width: 960, height: 1048 })).toBe(false);
    expect(near(r, { x: 0, y: 32, width: 965, height: 1048 })).toBe(false);
  });

  it("rounds to whole pixels, keeping the far edges", () => {
    expect(pixels({ x: 0.4, y: 10.5, width: 959.8, height: 0.2 })).toEqual({
      x: 0,
      y: 11,
      width: 960,
      height: 1,
    });
  });

  it("maximizes what fills the work area", () => {
    expect(fillsWorkArea({ x: 1, y: 33, width: 1918, height: 1046 }, MONITOR_1.workArea)).toBe(
      true,
    );
    expect(fillsWorkArea({ x: 0, y: 32, width: 960, height: 1048 }, MONITOR_1.workArea)).toBe(
      false,
    );
  });

  it("keys a placement by mode, position, and target", () => {
    const open = { kind: "app" as const, app: "code" };
    expect(placementKey("work", 0, open)).toBe('["work",0,{"kind":"app","app":"code"}]');
    expect(placementKey("work", 1, open)).not.toBe(placementKey("work", 0, open));
  });
});
