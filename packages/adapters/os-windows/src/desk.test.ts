import { windowInfoSchema } from "@deskos/core";
import { describe, expect, it } from "vitest";
import {
  appNameOf,
  isAppWindow,
  isShownAppWindow,
  near,
  pickExisting,
  pickLaunched,
  pickRunning,
  pixels,
  placementKey,
  toWindowInfo,
  WS_EX_APPWINDOW,
  WS_EX_NOACTIVATE,
  WS_EX_TOOLWINDOW,
} from "./desk.ts";
import { rawWindow } from "./fake-desk.ts";
import type { RawApp } from "./protocol.ts";

const none = new Set<number>();

describe("isAppWindow", () => {
  it("keeps windows people work in", () => {
    expect(isAppWindow(rawWindow())).toBe(true);
    expect(
      isAppWindow(
        rawWindow({ minimized: true, rect: { x: -32000, y: -32000, width: 160, height: 28 } }),
      ),
    ).toBe(true);
    expect(isShownAppWindow(rawWindow({ minimized: true }))).toBe(false);
  });

  it("drops the shell, overlays, popups, and other desktops", () => {
    expect(isAppWindow(rawWindow({ cloaked: true }))).toBe(false);
    expect(isAppWindow(rawWindow({ title: "  " }))).toBe(false);
    expect(isAppWindow(rawWindow({ className: "Progman", title: "Program Manager" }))).toBe(false);
    expect(isAppWindow(rawWindow({ className: "Shell_TrayWnd" }))).toBe(false);
    expect(isAppWindow(rawWindow({ exStyle: WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | 0x80000 }))).toBe(
      false,
    );
    expect(isAppWindow(rawWindow({ exStyle: WS_EX_NOACTIVATE }))).toBe(false);
    expect(isAppWindow(rawWindow({ owned: true }))).toBe(false);
    expect(isAppWindow(rawWindow({ rect: { x: 0, y: 0, width: 0, height: 0 } }))).toBe(false);
  });

  it("keeps a window that asks for a taskbar button even when owned", () => {
    expect(
      isAppWindow(rawWindow({ owned: true, exStyle: WS_EX_APPWINDOW | WS_EX_TOOLWINDOW })),
    ).toBe(true);
  });
});

describe("pickLaunched", () => {
  const old = rawWindow({ process: "code" });
  const before = new Set([old.hwnd]);

  it("takes the new window of the expected app", () => {
    const other = rawWindow({ process: "slack" });
    const mine = rawWindow({ process: "Code" });
    expect(pickLaunched([other, mine, old], before, none, { processes: ["code"] }, 0)).toBe(mine);
    expect(pickLaunched([other, old], before, none, { processes: ["code"] }, 0)).toBeNull();
  });

  it("knows a window by process id or packaged app id too", () => {
    const byPid = rawWindow({ process: "other", pid: 77 });
    expect(pickLaunched([byPid], before, none, { processes: ["code"] }, 77)).toBe(byPid);
    const store = rawWindow({ process: "Notepad", aumid: "N!App" });
    expect(pickLaunched([store], before, none, { processes: [], aumid: "N!App" }, 0)).toBe(store);
  });

  it("prefers the File Explorer window on the folder asked for", () => {
    const a = rawWindow({ process: "explorer", folder: "C:\\a" });
    const b = rawWindow({ process: "explorer", folder: "C:\\b\\" });
    const expect_ = { processes: ["explorer"], folder: "c:/b" };
    expect(pickLaunched([a, b], before, none, expect_, 0)).toBe(b);
  });

  it("takes any new window when nothing is expected, never a claimed or old one", () => {
    const fresh = rawWindow();
    expect(pickLaunched([old, fresh], before, none, { processes: [] }, 0)).toBe(fresh);
    expect(
      pickLaunched([old, fresh], before, new Set([fresh.hwnd]), { processes: [] }, 0),
    ).toBeNull();
    const minimized = rawWindow({ minimized: true });
    expect(pickLaunched([minimized], before, none, { processes: [] }, 0)).toBeNull();
  });
});

describe("pickRunning", () => {
  it("falls back to the running app's front window", () => {
    const back = rawWindow({ process: "spotify" });
    const front = rawWindow({ process: "spotify" });
    expect(pickRunning([front, back], none, { processes: ["spotify"] })).toBe(front);
    expect(pickRunning([front, back], new Set([front.hwnd]), { processes: ["spotify"] })).toBe(
      back,
    );
    expect(pickRunning([front], none, { processes: [] })).toBeNull();
  });
});

describe("pickExisting (F2 AC4)", () => {
  it("finds the window this placement put there last time, if it is still the same one", () => {
    const w = rawWindow({ process: "msedge", pid: 9 });
    const target = { kind: "url" as const, url: "https://x.test" };
    expect(
      pickExisting([w], none, target, { processes: ["msedge"] }, { hwnd: w.hwnd, pid: 9 }),
    ).toBe(w);
    // A reused handle now belongs to another process.
    expect(
      pickExisting([w], none, target, { processes: ["msedge"] }, { hwnd: w.hwnd, pid: 10 }),
    ).toBeNull();
    expect(
      pickExisting([w], new Set([w.hwnd]), target, { processes: [] }, { hwnd: w.hwnd, pid: 9 }),
    ).toBeNull();
    // Another browser window is somebody else's page.
    expect(pickExisting([w], none, target, { processes: ["msedge"] }, undefined)).toBeNull();
  });

  it("reuses a File Explorer window on the same folder", () => {
    const w = rawWindow({ process: "explorer", folder: "C:\\Work" });
    const target = { kind: "folder" as const, path: "C:\\work\\" };
    expect(
      pickExisting([w], none, target, { processes: ["explorer"], folder: "C:\\work" }, undefined),
    ).toBe(w);
    expect(pickExisting([w], none, target, { processes: ["explorer"] }, undefined)).toBeNull();
  });

  it("reuses the app's window, and with a file, the one showing it", () => {
    const notes = rawWindow({ process: "Code", title: "notes.md - Visual Studio Code" });
    const draft = rawWindow({ process: "Code", title: "draft.md - Visual Studio Code" });
    const app = { kind: "app" as const, app: "code" };
    expect(pickExisting([notes, draft], none, app, { processes: ["code"] }, undefined)).toBe(notes);
    const file = { kind: "app" as const, app: "code", path: "C:\\docs\\Draft.md" };
    expect(pickExisting([notes, draft], none, file, { processes: ["code"] }, undefined)).toBe(
      draft,
    );
    const missing = { kind: "app" as const, app: "code", path: "C:\\docs\\other.md" };
    expect(
      pickExisting([notes, draft], none, missing, { processes: ["code"] }, undefined),
    ).toBeNull();
    expect(pickExisting([notes], none, app, { processes: [] }, undefined)).toBeNull();
    const terminal = { kind: "terminal" as const, cwd: "C:\\x" };
    expect(pickExisting([notes], none, terminal, { processes: ["code"] }, undefined)).toBeNull();
  });
});

describe("appNameOf and toWindowInfo", () => {
  const apps: RawApp[] = [
    { name: "Visual Studio Code", id: "Microsoft.VisualStudioCode", exe: "C:\\VS\\Code.exe" },
    { name: "Notepad", id: "N!App" },
    { name: "File Explorer", id: "Microsoft.Windows.Explorer" },
  ];

  it("names the app the way a mode can open it again", () => {
    expect(appNameOf(rawWindow({ aumid: "N!App" }), apps)).toBe("Notepad");
    expect(appNameOf(rawWindow({ exe: "c:\\vs\\code.exe" }), apps)).toBe("Visual Studio Code");
    expect(
      appNameOf(rawWindow({ process: "explorer", exe: "C:\\Windows\\explorer.exe" }), apps),
    ).toBe("File Explorer");
    expect(appNameOf(rawWindow({ process: "tool", exe: "C:\\Tools\\tool.exe" }), apps)).toBe(
      "C:\\Tools\\tool.exe",
    );
    const long = `C:\\${"x".repeat(220)}\\tool.exe`;
    expect(appNameOf(rawWindow({ process: "tool", exe: long }), apps)).toBe("tool");
    const unknown = rawWindow();
    delete (unknown as { exe?: string }).exe;
    delete (unknown as { process?: string }).process;
    expect(appNameOf(unknown, apps)).toBe("Unknown app");
  });

  it("describes windows in the shape capture takes", () => {
    const folder = rawWindow({
      hwnd: 77,
      process: "explorer",
      folder: "C:\\Work",
      title: ` ${"t".repeat(600)}`,
    });
    const info = toWindowInfo(folder, apps);
    expect(info).toMatchObject({
      id: "77",
      app: "File Explorer",
      monitorId: "\\\\.\\DISPLAY1",
      open: { kind: "folder", path: "C:\\Work" },
    });
    expect(info?.title).toHaveLength(500);
    expect(windowInfoSchema.safeParse(info).success).toBe(true);
    expect(toWindowInfo(rawWindow({ title: "" }), apps)).not.toHaveProperty("title");
    expect(toWindowInfo(rawWindow({ monitor: "" }), apps)).toBeNull();
  });
});

describe("rectangles", () => {
  it("compares within a couple of pixels and rounds to whole ones", () => {
    const r = { x: 0, y: 0, width: 960, height: 1040 };
    expect(near(r, { x: 1, y: -2, width: 961, height: 1041 })).toBe(true);
    expect(near(r, { x: 0, y: 0, width: 957, height: 1040 })).toBe(false);
    expect(pixels({ x: 640.4, y: 0, width: 639.7, height: 346.6667 })).toEqual({
      x: 640,
      y: 0,
      width: 640,
      height: 347,
    });
    expect(pixels({ x: 0, y: 0, width: 0.2, height: 0.2 })).toEqual({
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    });
  });

  it("keys a placement by mode, position, and what it opens", () => {
    const a = placementKey("m", 0, { kind: "url", url: "https://x.test" });
    expect(a).toBe(placementKey("m", 0, { kind: "url", url: "https://x.test" }));
    expect(a).not.toBe(placementKey("m", 1, { kind: "url", url: "https://x.test" }));
    expect(a).not.toBe(placementKey("n", 0, { kind: "url", url: "https://x.test" }));
  });
});
