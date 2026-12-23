import { windowInfoSchema } from "@deskos/core";
import { describe, expect, it } from "vitest";
import {
  appNameOf,
  isAppWindow,
  isShownAppWindow,
  matchesExpect,
  monitorOf,
  near,
  pickExisting,
  pickLaunched,
  pickRunning,
  placementKey,
  points,
  toWindowInfo,
} from "./desk.ts";
import { MONITOR_1, MONITOR_2, rawWindow } from "./fake-desk.ts";
import type { Expect } from "./launch.ts";

const HOME = "/Users/me";
const CODE: Expect = { bundleIds: ["com.microsoft.vscode"] };
const FINDER: Expect = { bundleIds: ["com.apple.finder"], document: "/Users/me/Work" };
const NONE = new Set<number>();

function finder(document?: string) {
  return rawWindow({
    app: "Finder",
    bundleId: "com.apple.finder",
    bundlePath: "/System/Library/CoreServices/Finder.app",
    pid: 200,
    ...(document === undefined ? {} : { document }),
  });
}

describe("isAppWindow", () => {
  it("takes normal, visible, standard windows on this Space or minimized", () => {
    expect(isAppWindow(rawWindow())).toBe(true);
    expect(isAppWindow(rawWindow({ subrole: undefined }))).toBe(true);
    expect(isAppWindow(rawWindow({ onScreen: false, minimized: true }))).toBe(true);
  });

  it("leaves out panels, menus, invisible and tiny windows, and background apps", () => {
    expect(isAppWindow(rawWindow({ layer: 3 }))).toBe(false);
    expect(isAppWindow(rawWindow({ alpha: 0 }))).toBe(false);
    expect(isAppWindow(rawWindow({ policy: 2 }))).toBe(false);
    expect(isAppWindow(rawWindow({ rect: { x: 0, y: 0, width: 99, height: 400 } }))).toBe(false);
    expect(isAppWindow(rawWindow({ rect: { x: 0, y: 0, width: 400, height: 59 } }))).toBe(false);
    expect(isAppWindow(rawWindow({ subrole: "AXDialog" }))).toBe(false);
    expect(isAppWindow(rawWindow({ subrole: "AXFloatingWindow" }))).toBe(false);
  });

  it("leaves out windows on another Space or of hidden apps", () => {
    expect(isAppWindow(rawWindow({ onScreen: false }))).toBe(false);
  });

  it("counts only windows with a place on screen as shown", () => {
    expect(isShownAppWindow(rawWindow())).toBe(true);
    expect(isShownAppWindow(rawWindow({ onScreen: false, minimized: true }))).toBe(false);
  });
});

describe("matchesExpect", () => {
  it("matches the launched process, or the app by bundle id in any case", () => {
    expect(matchesExpect(rawWindow({ bundleId: "com.microsoft.VSCode" }), CODE)).toBe(true);
    expect(matchesExpect(rawWindow({ bundleId: "com.other" }), CODE)).toBe(false);
    expect(matchesExpect(rawWindow({ bundleId: "com.other", pid: 9 }), CODE, 9)).toBe(true);
    expect(matchesExpect(rawWindow({ bundleId: "com.other", pid: 9 }), CODE, 0)).toBe(false);
  });
});

describe("pickLaunched", () => {
  it("takes the new window of the app, newest first", () => {
    const old = rawWindow();
    const newer = rawWindow();
    const newest = rawWindow();
    const before = new Set([old.id]);
    expect(pickLaunched([newest, newer, old], before, NONE, CODE, 0)).toBe(newest);
    expect(pickLaunched([newest, newer, old], before, new Set([newest.id]), CODE, 0)).toBe(newer);
    expect(pickLaunched([old], before, NONE, CODE, 0)).toBeNull();
  });

  it("takes an old window that now shows the folder asked for", () => {
    const old = finder("/users/me/work");
    expect(pickLaunched([old], new Set([old.id]), NONE, FINDER, 0)).toBe(old);
    const elsewhere = finder("/Users/me/Other");
    expect(pickLaunched([elsewhere], new Set([elsewhere.id]), NONE, FINDER, 0)).toBeNull();
  });

  it("skips other apps' new windows, and windows not shown", () => {
    const other = rawWindow({ bundleId: "com.other" });
    const hidden = rawWindow({ onScreen: false, minimized: true });
    expect(pickLaunched([other, hidden], NONE, NONE, CODE, 0)).toBeNull();
    expect(pickLaunched([other], NONE, NONE, CODE, other.pid)).toBe(other);
  });

  it("takes any new window when it cannot know the app", () => {
    const w = rawWindow({ bundleId: "com.other" });
    expect(pickLaunched([w], NONE, NONE, { bundleIds: [] }, 0)).toBe(w);
  });
});

describe("pickRunning", () => {
  it("takes the app's front window when no new one came", () => {
    const back = rawWindow();
    const front = rawWindow();
    const other = rawWindow({ bundleId: "com.other" });
    expect(pickRunning([other, front, back], NONE, CODE)).toBe(front);
    expect(pickRunning([other, front, back], new Set([front.id]), CODE)).toBe(back);
    expect(pickRunning([other], NONE, CODE)).toBeNull();
    expect(pickRunning([other], NONE, { bundleIds: [] })).toBeNull();
  });
});

describe("pickExisting", () => {
  it("takes the window this placement put there last time, if the same process has it", () => {
    const w = rawWindow({ bundleId: "com.google.chrome", pid: 50 });
    const page = { kind: "url", url: "https://x.test" } as const;
    const chrome = { bundleIds: ["com.google.chrome"] };
    expect(pickExisting([w], NONE, page, chrome, { id: w.id, pid: 50 })).toBe(w);
    expect(pickExisting([w], NONE, page, chrome, { id: w.id, pid: 51 })).toBeNull();
    expect(pickExisting([w], new Set([w.id]), page, chrome, { id: w.id, pid: 50 })).toBeNull();
    expect(pickExisting([w], NONE, page, chrome, undefined)).toBeNull();
  });

  it("takes a Finder window on the same folder", () => {
    const other = finder("/Users/me/Other");
    const same = finder("/Users/me/work/");
    const folder = { kind: "folder", path: "~/Work" } as const;
    expect(pickExisting([other, same], NONE, folder, FINDER, undefined)).toBe(same);
    expect(pickExisting([other], NONE, folder, FINDER, undefined)).toBeNull();
  });

  it("takes the app's window, the one showing the file when there is one", () => {
    const a = rawWindow({ title: "a.md", document: "/Users/me/a.md" });
    const b = rawWindow({ title: "plan.md - notes" });
    const app = { kind: "app", app: "code" } as const;
    expect(pickExisting([a, b], NONE, app, CODE, undefined)).toBe(a);
    const withB = { kind: "app", app: "code", path: "~/notes/plan.md" } as const;
    expect(
      pickExisting(
        [a, b],
        NONE,
        withB,
        { ...CODE, document: "/Users/me/notes/plan.md" },
        undefined,
      ),
    ).toBe(b);
    const withA = { kind: "app", app: "code", path: "/Users/me/A.md" } as const;
    expect(
      pickExisting([b, a], NONE, withA, { ...CODE, document: "/Users/me/A.md" }, undefined),
    ).toBe(a);
    const withC = { kind: "app", app: "code", path: "/Users/me/c.md" } as const;
    expect(
      pickExisting([a, b], NONE, withC, { ...CODE, document: "/Users/me/c.md" }, undefined),
    ).toBeNull();
  });

  it("never takes some window of an app it cannot name, or of a terminal", () => {
    const w = rawWindow();
    const app = { kind: "app", app: "~/bin/Tool.app" } as const;
    expect(pickExisting([w], NONE, app, { bundleIds: [] }, undefined)).toBeNull();
    const term = rawWindow({ bundleId: "com.apple.Terminal" });
    const terminal = { kind: "terminal", cwd: "~" } as const;
    expect(
      pickExisting([term], NONE, terminal, { bundleIds: ["com.apple.terminal"] }, undefined),
    ).toBeNull();
  });
});

describe("monitorOf", () => {
  const monitors = [MONITOR_1, MONITOR_2];

  it("is the screen holding the window's center", () => {
    expect(monitorOf({ x: 1300, y: 0, width: 400, height: 300 }, monitors)).toBe(MONITOR_2);
    expect(monitorOf({ x: 1100, y: 0, width: 400, height: 300 }, monitors)).toBe(MONITOR_1);
  });

  it("else the screen it overlaps most, else none", () => {
    expect(monitorOf({ x: 1200, y: 800, width: 400, height: 300 }, monitors)).toBe(MONITOR_2);
    expect(monitorOf({ x: -900, y: -900, width: 100, height: 100 }, monitors)).toBeNull();
  });
});

describe("appNameOf", () => {
  it("is the app's name in Applications when it lives there", () => {
    expect(appNameOf(rawWindow(), HOME)).toBe("Visual Studio Code");
    expect(appNameOf(finder(), HOME)).toBe("Finder");
    expect(
      appNameOf(rawWindow({ bundlePath: "/System/Applications/Utilities/Terminal.app" }), HOME),
    ).toBe("Terminal");
    expect(appNameOf(rawWindow({ bundlePath: "/Users/me/Applications/Tool.app" }), HOME)).toBe(
      "Tool",
    );
  });

  it("is the full path elsewhere, and the app's own name without a bundle", () => {
    expect(appNameOf(rawWindow({ bundlePath: "/Users/me/bin/Tool.app" }), HOME)).toBe(
      "/Users/me/bin/Tool.app",
    );
    const deep = `/Users/me/${"x/".repeat(100)}Tool.app`;
    expect(appNameOf(rawWindow({ bundlePath: deep, app: "Tool" }), HOME)).toBe("Tool");
    expect(appNameOf(rawWindow({ bundlePath: "/usr/local/bin/tool", app: "tool" }), HOME)).toBe(
      "tool",
    );
    expect(appNameOf(rawWindow({ bundlePath: "", app: "" }), HOME)).toBe("Unknown app");
  });
});

describe("toWindowInfo", () => {
  const monitors = [MONITOR_1, MONITOR_2];

  it("says how to open the window again", () => {
    const folder = toWindowInfo(finder("/Users/me/Work"), monitors, HOME);
    expect(folder?.open).toEqual({ kind: "folder", path: "/Users/me/Work" });
    const term = rawWindow({
      bundleId: "com.apple.Terminal",
      bundlePath: "/System/Applications/Utilities/Terminal.app",
      document: "/Users/me/code",
    });
    expect(toWindowInfo(term, monitors, HOME)?.open).toEqual({
      kind: "terminal",
      cwd: "/Users/me/code",
    });
    const doc = rawWindow({ document: "/Users/me/notes/plan.md" });
    expect(toWindowInfo(doc, monitors, HOME)?.open).toEqual({
      kind: "app",
      app: "Visual Studio Code",
      path: "/Users/me/notes/plan.md",
    });
    expect(toWindowInfo(rawWindow(), monitors, HOME)?.open).toBeUndefined();
  });

  it("is a valid WindowInfo, without an empty title", () => {
    const w = rawWindow({
      id: 812,
      title: "  ",
      rect: { x: 1500, y: 30, width: 900, height: 700 },
    });
    const info = toWindowInfo(w, monitors, HOME);
    expect(info).toEqual({
      id: "812",
      app: "Visual Studio Code",
      monitorId: "2",
      rect: { x: 1500, y: 30, width: 900, height: 700 },
    });
    expect(windowInfoSchema.safeParse(info).success).toBe(true);
    const titled = toWindowInfo(rawWindow({ title: "plan.md" }), monitors, HOME);
    expect(windowInfoSchema.safeParse(titled).success).toBe(true);
    expect(titled?.title).toBe("plan.md");
  });

  it("is null for a window off every screen", () => {
    const far = rawWindow({ rect: { x: 9000, y: 9000, width: 500, height: 500 } });
    expect(toWindowInfo(far, monitors, HOME)).toBeNull();
  });
});

describe("geometry", () => {
  it("calls rectangles within a couple of points the same", () => {
    const r = { x: 0, y: 25, width: 720, height: 800 };
    expect(near(r, { x: 1, y: 26, width: 720, height: 799 })).toBe(true);
    expect(near(r, { x: 0, y: 25, width: 716, height: 800 })).toBe(false);
  });

  it("rounds to whole points without losing an edge", () => {
    expect(points({ x: 0.4, y: 25.5, width: 719.7, height: 800.2 })).toEqual({
      x: 0,
      y: 26,
      width: 720,
      height: 800,
    });
    expect(points({ x: 10, y: 10, width: 0.2, height: 0.1 })).toEqual({
      x: 10,
      y: 10,
      width: 1,
      height: 1,
    });
  });

  it("keys a placement by mode, place, and what it opens", () => {
    const open = { kind: "folder", path: "~/a" } as const;
    expect(placementKey("work", 0, open)).toBe(placementKey("work", 0, { ...open }));
    expect(placementKey("work", 0, open)).not.toBe(placementKey("work", 1, open));
    expect(placementKey("work", 0, open)).not.toBe(placementKey("play", 0, open));
  });
});
