import path from "node:path";
import type { OpenTarget, WindowInfo } from "@deskos/core";
import { type Expect, samePath } from "./launch.ts";
import type { RawMonitor, RawRect, RawWindow } from "./protocol.ts";

/**
 * Which windows are app windows, which one a launch produced, which one a
 * mode run again should move, and how a window reads back as a mode entry.
 * Pure functions over what the helper lists.
 */

/** Smaller than this is a palette, a popover, or a helper's own window. */
const MIN_WIDTH = 100;
const MIN_HEIGHT = 60;

/** Background-only processes (NSApplicationActivationPolicyProhibited). */
const BACKGROUND_ONLY = 2;

/**
 * A window the owner would call an app's window: the normal layer, visible,
 * a real size, a standard window when the Accessibility API says, and on
 * this Space or minimized.
 */
export function isAppWindow(w: RawWindow): boolean {
  if (w.layer !== 0 || w.alpha <= 0 || w.policy === BACKGROUND_ONLY) return false;
  if (w.rect.width < MIN_WIDTH || w.rect.height < MIN_HEIGHT) return false;
  if (w.subrole !== undefined && w.subrole !== "AXStandardWindow") return false;
  return w.onScreen || w.minimized === true;
}

/** An app window with a place on screen, for "save current layout". */
export function isShownAppWindow(w: RawWindow): boolean {
  return isAppWindow(w) && w.onScreen && w.minimized !== true;
}

export function matchesExpect(w: RawWindow, expect: Expect, pid = 0): boolean {
  if (pid > 0 && w.pid === pid) return true;
  return expect.bundleIds.includes(w.bundleId.toLowerCase());
}

function expectsAnything(expect: Expect): boolean {
  return expect.bundleIds.length === 0;
}

function showsDocument(w: RawWindow, document: string): boolean {
  return w.document !== undefined && samePath(w.document, document);
}

/**
 * The window a launch produced: a window of the app showing the file or
 * folder asked for (it may be an old window that took the request as a
 * tab), else a new one since `before`, not already placed in this run.
 * Front to back, so the newest wins.
 */
export function pickLaunched(
  windows: readonly RawWindow[],
  before: ReadonlySet<number>,
  claimed: ReadonlySet<number>,
  expect: Expect,
  pid: number,
): RawWindow | null {
  const usable = windows.filter((w) => isShownAppWindow(w) && !claimed.has(w.id));
  const document = expect.document;
  if (document !== undefined) {
    const shown = usable.find((w) => showsDocument(w, document) && matchesExpect(w, expect, pid));
    if (shown) return shown;
  }
  const fresh = usable.filter((w) => !before.has(w.id));
  const match = fresh.find((w) => matchesExpect(w, expect, pid));
  if (match) return match;
  return expectsAnything(expect) ? (fresh[0] ?? null) : null;
}

/**
 * When no new window came: the app took the request in a window it had
 * (Safari opening a page in a tab). Its front window.
 */
export function pickRunning(
  windows: readonly RawWindow[],
  claimed: ReadonlySet<number>,
  expect: Expect,
): RawWindow | null {
  if (expectsAnything(expect)) return null;
  return (
    windows.find((w) => isAppWindow(w) && !claimed.has(w.id) && matchesExpect(w, expect)) ?? null
  );
}

export interface Remembered {
  readonly id: number;
  readonly pid: number;
}

/**
 * The open window a mode run again should move instead of opening another
 * (F2 AC4): the one this placement put there last time, a Finder window on
 * the same folder, or the app's own window (with a file, the one showing
 * it). Pages and terminals are only ever the remembered window.
 */
export function pickExisting(
  windows: readonly RawWindow[],
  claimed: ReadonlySet<number>,
  target: OpenTarget,
  expect: Expect,
  remembered: Remembered | undefined,
): RawWindow | null {
  const open = windows.filter((w) => isAppWindow(w) && !claimed.has(w.id));
  if (remembered) {
    const same = open.find((w) => w.id === remembered.id && w.pid === remembered.pid);
    if (same) return same;
  }
  const document = expect.document;
  if (target.kind === "folder") {
    if (document === undefined) return null;
    return open.find((w) => matchesExpect(w, expect) && showsDocument(w, document)) ?? null;
  }
  if (target.kind !== "app" || expectsAnything(expect)) return null;
  const mine = open.filter((w) => matchesExpect(w, expect));
  if (target.path === undefined) return mine[0] ?? null;
  if (document !== undefined) {
    const shown = mine.find((w) => showsDocument(w, document));
    if (shown) return shown;
  }
  const file = path.posix.basename(target.path).toLowerCase();
  return mine.find((w) => w.title.toLowerCase().includes(file)) ?? null;
}

function overlap(a: RawRect, b: RawRect): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/** The screen holding the window's center, else the one it overlaps most. */
export function monitorOf(rect: RawRect, monitors: readonly RawMonitor[]): RawMonitor | null {
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  const inside = monitors.find(
    (m) =>
      cx >= m.bounds.x &&
      cx < m.bounds.x + m.bounds.width &&
      cy >= m.bounds.y &&
      cy < m.bounds.y + m.bounds.height,
  );
  if (inside) return inside;
  let best: RawMonitor | null = null;
  let area = 0;
  for (const m of monitors) {
    const a = overlap(rect, m.bounds);
    if (a > area) {
      best = m;
      area = a;
    }
  }
  return best;
}

const APP_FOLDERS = [
  "/Applications",
  "/Applications/Utilities",
  "/System/Applications",
  "/System/Applications/Utilities",
  "/System/Library/CoreServices",
];

/**
 * What to call the window's app so a mode can open it again: its name in
 * Applications (Visual Studio Code, not the Code it calls itself), else
 * the full path to the .app.
 */
export function appNameOf(w: RawWindow, home: string): string {
  const p = w.bundlePath;
  if (p.toLowerCase().endsWith(".app")) {
    const folder = path.posix.dirname(p);
    const known = [...APP_FOLDERS, path.posix.join(home, "Applications")];
    if (known.includes(folder)) return path.posix.basename(p).slice(0, -4);
    if (p.length <= 200) return p;
  }
  return (w.app || "Unknown app").slice(0, 200);
}

/** How to bring the window back: Finder folders, Terminal folders, an app's file. */
function openOf(w: RawWindow, app: string): OpenTarget | undefined {
  const document = w.document;
  if (document === undefined || document.length > 1000) return undefined;
  switch (w.bundleId.toLowerCase()) {
    case "com.apple.finder":
      return { kind: "folder", path: document };
    case "com.apple.terminal":
      return { kind: "terminal", cwd: document };
    default:
      return { kind: "app", app, path: document };
  }
}

export function toWindowInfo(
  w: RawWindow,
  monitors: readonly RawMonitor[],
  home: string,
): WindowInfo | null {
  const monitor = monitorOf(w.rect, monitors);
  if (monitor === null || w.rect.width <= 0 || w.rect.height <= 0) return null;
  const title = w.title.trim().slice(0, 500);
  const app = appNameOf(w, home);
  const open = openOf(w, app);
  return {
    id: String(w.id),
    app,
    ...(title === "" ? {} : { title }),
    monitorId: monitor.id,
    rect: { x: w.rect.x, y: w.rect.y, width: w.rect.width, height: w.rect.height },
    ...(open === undefined ? {} : { open }),
  };
}

/** Within a couple of points on every edge. */
export function near(a: RawRect, b: RawRect, slack = 2): boolean {
  return (
    Math.abs(a.x - b.x) <= slack &&
    Math.abs(a.y - b.y) <= slack &&
    Math.abs(a.x + a.width - (b.x + b.width)) <= slack &&
    Math.abs(a.y + a.height - (b.y + b.height)) <= slack
  );
}

/** Whole points: windows sit on whole points anyway. */
export function points(r: RawRect): RawRect {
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
