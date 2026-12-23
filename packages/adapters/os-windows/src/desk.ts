import path from "node:path";
import type { OpenTarget, WindowInfo } from "@deskos/core";
import { type Expect, sameFolder } from "./launch.ts";
import type { RawApp, RawRect, RawWindow } from "./protocol.ts";

/**
 * Which of Win32's windows are ones a person works in, which one a launch
 * produced, and which one a mode run again should reuse (F2 AC4). Pure.
 */

export const WS_EX_TOOLWINDOW = 0x80;
export const WS_EX_APPWINDOW = 0x40000;
export const WS_EX_NOACTIVATE = 0x08000000;

/** The shell's own windows: the desktop, taskbars, system overlays. */
const SHELL_CLASSES = new Set([
  "Progman",
  "WorkerW",
  "Shell_TrayWnd",
  "Shell_SecondaryTrayWnd",
  "Windows.UI.Core.CoreWindow",
  "XamlExplorerHostIslandWindow",
  "ApplicationManager_ImmersiveShellWindow",
]);

/**
 * On this virtual desktop (others are cloaked), titled, and not a tool
 * palette, popup, or overlay. Minimized windows count: a mode can restore one.
 */
export function isAppWindow(w: RawWindow): boolean {
  if (w.cloaked || w.title.trim() === "" || SHELL_CLASSES.has(w.className)) return false;
  const forced = (w.exStyle & WS_EX_APPWINDOW) !== 0;
  if (!forced) {
    if (w.owned) return false;
    if ((w.exStyle & WS_EX_TOOLWINDOW) !== 0 || (w.exStyle & WS_EX_NOACTIVATE) !== 0) return false;
  }
  return w.minimized || (w.rect.width > 0 && w.rect.height > 0);
}

/** An app window with a place on screen, for "save current layout". */
export function isShownAppWindow(w: RawWindow): boolean {
  return isAppWindow(w) && !w.minimized;
}

export function matchesExpect(w: RawWindow, expect: Expect, pid = 0): boolean {
  if (pid > 0 && w.pid === pid) return true;
  if (expect.aumid !== undefined && w.aumid === expect.aumid) return true;
  const name = w.process?.toLowerCase();
  return name !== undefined && expect.processes.includes(name);
}

function expectsAnything(expect: Expect): boolean {
  return expect.processes.length === 0 && expect.aumid === undefined;
}

/**
 * The window a launch produced: new since `before`, not already placed in
 * this run, from the expected app (any app when nothing is expected).
 * Front to back, so the newest wins.
 */
export function pickLaunched(
  windows: readonly RawWindow[],
  before: ReadonlySet<number>,
  claimed: ReadonlySet<number>,
  expect: Expect,
  pid: number,
): RawWindow | null {
  const fresh = windows.filter(
    (w) => isShownAppWindow(w) && !before.has(w.hwnd) && !claimed.has(w.hwnd),
  );
  const folder = expect.folder;
  if (folder !== undefined) {
    const shown = fresh.find((w) => w.folder !== undefined && sameFolder(w.folder, folder));
    if (shown) return shown;
  }
  const match = fresh.find((w) => matchesExpect(w, expect, pid));
  if (match) return match;
  return expectsAnything(expect) ? (fresh[0] ?? null) : null;
}

/**
 * When no new window came: the app was already running and took the
 * request in a window it had (one-instance apps do). Its front window.
 */
export function pickRunning(
  windows: readonly RawWindow[],
  claimed: ReadonlySet<number>,
  expect: Expect,
): RawWindow | null {
  if (expectsAnything(expect)) return null;
  return (
    windows.find((w) => isAppWindow(w) && !claimed.has(w.hwnd) && matchesExpect(w, expect)) ?? null
  );
}

export interface Remembered {
  readonly hwnd: number;
  readonly pid: number;
}

/**
 * The open window a mode run again should move instead of opening another
 * (F2 AC4): the one this placement put there last time, a File Explorer
 * window on the same folder, or the app's own window (with a file, one
 * whose title names it). Pages and terminals are only ever the remembered
 * window: any other one is something else.
 */
export function pickExisting(
  windows: readonly RawWindow[],
  claimed: ReadonlySet<number>,
  target: OpenTarget,
  expect: Expect,
  remembered: Remembered | undefined,
): RawWindow | null {
  const open = windows.filter((w) => isAppWindow(w) && !claimed.has(w.hwnd));
  if (remembered) {
    const same = open.find((w) => w.hwnd === remembered.hwnd && w.pid === remembered.pid);
    if (same) return same;
  }
  if (target.kind === "folder") {
    const folder = expect.folder;
    if (folder === undefined) return null;
    return open.find((w) => w.folder !== undefined && sameFolder(w.folder, folder)) ?? null;
  }
  if (target.kind !== "app" || expectsAnything(expect)) return null;
  const mine = open.filter((w) => matchesExpect(w, expect));
  if (target.path === undefined) return mine[0] ?? null;
  const file = path.win32.basename(target.path).toLowerCase();
  return mine.find((w) => w.title.toLowerCase().includes(file)) ?? null;
}

/** Apps whose Start menu name the process name does not give. */
const SHELL_APPS: Record<string, string> = { explorer: "File Explorer" };

/**
 * What to call the window's app so a mode can open it again: its Start
 * menu name when one matches, else the .exe's full path.
 */
export function appNameOf(w: RawWindow, apps: readonly RawApp[]): string {
  if (w.aumid !== undefined) {
    const entry = apps.find((a) => a.id === w.aumid);
    if (entry) return entry.name;
  }
  if (w.exe !== undefined) {
    const exe = w.exe.toLowerCase();
    const entry = apps.find((a) => a.exe?.toLowerCase() === exe);
    if (entry) return entry.name;
  }
  const shell = w.process === undefined ? undefined : SHELL_APPS[w.process.toLowerCase()];
  if (shell !== undefined && apps.some((a) => a.name === shell)) return shell;
  if (w.exe !== undefined && w.exe.length <= 200) return w.exe;
  return (w.process ?? "Unknown app").slice(0, 200);
}

export function toWindowInfo(w: RawWindow, apps: readonly RawApp[]): WindowInfo | null {
  if (w.monitor === "" || w.rect.width <= 0 || w.rect.height <= 0) return null;
  const title = w.title.trim().slice(0, 500);
  return {
    id: String(w.hwnd),
    app: appNameOf(w, apps),
    ...(title === "" ? {} : { title }),
    monitorId: w.monitor,
    rect: { x: w.rect.x, y: w.rect.y, width: w.rect.width, height: w.rect.height },
    ...(w.folder === undefined ? {} : { open: { kind: "folder" as const, path: w.folder } }),
  };
}

/** Within a couple of pixels on every edge. */
export function near(a: RawRect, b: RawRect, slack = 2): boolean {
  return (
    Math.abs(a.x - b.x) <= slack &&
    Math.abs(a.y - b.y) <= slack &&
    Math.abs(a.x + a.width - (b.x + b.width)) <= slack &&
    Math.abs(a.y + a.height - (b.y + b.height)) <= slack
  );
}

/** Whole pixels, which is all SetWindowPos takes. */
export function pixels(r: RawRect): RawRect {
  const x = Math.round(r.x);
  const y = Math.round(r.y);
  return {
    x,
    y,
    width: Math.max(1, Math.round(r.x + r.width) - x),
    height: Math.max(1, Math.round(r.y + r.height) - y),
  };
}

/** Same key for the same thing in the same place of the same mode. */
export function placementKey(modeId: string, index: number, open: OpenTarget): string {
  return JSON.stringify([modeId, index, open]);
}
