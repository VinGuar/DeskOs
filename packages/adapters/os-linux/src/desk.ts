import path from "node:path";
import type { OpenTarget, WindowInfo } from "@deskos/core";
import { classesOf, type DesktopEntry } from "./desktop-entries.ts";
import type { Expect } from "./launch.ts";
import type { RawMonitor, RawRect, RawWindow } from "./protocol.ts";

/**
 * Which windows are app windows, which one a launch produced, which one a
 * mode run again should move, and how a window reads back as a mode entry.
 * Pure functions over what the helper lists.
 */

const MIN_WIDTH = 100;
const MIN_HEIGHT = 60;

const NORMAL = "_NET_WM_WINDOW_TYPE_NORMAL";
const HIDDEN = "_NET_WM_STATE_HIDDEN";
const SKIP_TASKBAR = "_NET_WM_STATE_SKIP_TASKBAR";

/**
 * A window the owner would call an app's window: a normal window (or one
 * with no type), in the taskbar, a real size. It may be minimized or on
 * another desktop.
 */
export function isAppWindow(w: RawWindow): boolean {
  if (w.types.length > 0 && !w.types.includes(NORMAL)) return false;
  if (w.states.includes(SKIP_TASKBAR)) return false;
  if (w.rect.width < MIN_WIDTH || w.rect.height < MIN_HEIGHT) return false;
  return w.managed || w.viewable;
}

/** An app window on screen now: this desktop (or all), not minimized. */
export function isShownAppWindow(w: RawWindow, desktop: number): boolean {
  return (
    isAppWindow(w) &&
    w.viewable &&
    !w.states.includes(HIDDEN) &&
    (w.desktop === -1 || w.desktop === desktop || !w.managed)
  );
}

export function matchesExpect(w: RawWindow, expect: Expect, pid = 0): boolean {
  if (pid > 0 && w.pid === pid) return true;
  const [instance, klass] = w.wmClass;
  return (
    expect.classes.includes(instance.toLowerCase()) || expect.classes.includes(klass.toLowerCase())
  );
}

function expectsAnything(expect: Expect): boolean {
  return expect.classes.length === 0;
}

/** The title names the file: editors show `plan.md - Code` and the like. */
export function titleShowsFile(title: string, file: string): boolean {
  const base = path.posix.basename(file).toLowerCase();
  return base !== "" && title.toLowerCase().includes(base);
}

/** The title is the folder: file managers show its name, some its path. */
export function titleShowsFolder(title: string, folder: string): boolean {
  const t = title.trim().toLowerCase();
  const full = folder.toLowerCase();
  const base = path.posix.basename(folder).toLowerCase();
  if (base === "") return t === full;
  return t === base || t === full || t.startsWith(`${base} `) || t.startsWith(`${full} `);
}

/**
 * The window a launch produced: one of the app showing the file asked for
 * (a tab in an old window counts), else a new one since `before`, not
 * already placed in this run. Front to back, so the newest wins.
 */
export function pickLaunched(
  windows: readonly RawWindow[],
  before: ReadonlySet<number>,
  claimed: ReadonlySet<number>,
  expect: Expect,
  pid: number,
  desktop: number,
): RawWindow | null {
  const usable = windows.filter((w) => isShownAppWindow(w, desktop) && !claimed.has(w.id));
  const document = expect.document;
  const fresh = usable.filter((w) => !before.has(w.id));
  const match = fresh.find((w) => matchesExpect(w, expect, pid));
  if (match) return match;
  if (document !== undefined && !expectsAnything(expect)) {
    const shown = usable.find(
      (w) => matchesExpect(w, expect, pid) && titleShowsFile(w.title, document),
    );
    if (shown) return shown;
  }
  return expectsAnything(expect) ? (fresh[0] ?? null) : null;
}

/** When no new window came: the app took the request in a window it had. Its front window. */
export function pickRunning(
  windows: readonly RawWindow[],
  claimed: ReadonlySet<number>,
  expect: Expect,
  desktop: number,
): RawWindow | null {
  if (expectsAnything(expect)) return null;
  return (
    windows.find(
      (w) => isShownAppWindow(w, desktop) && !claimed.has(w.id) && matchesExpect(w, expect),
    ) ?? null
  );
}

export interface Remembered {
  readonly id: number;
  readonly pid: number;
}

/**
 * The open window a mode run again should move instead of opening another
 * (F2 AC4): the one this placement put there last time, a file manager
 * window on the same folder, or the app's own window (with a file, the one
 * naming it). Pages and terminals are only ever the remembered window.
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
    if (document === undefined || expectsAnything(expect)) return null;
    return (
      open.find((w) => matchesExpect(w, expect) && titleShowsFolder(w.title, document)) ?? null
    );
  }
  if (target.kind !== "app" || expectsAnything(expect)) return null;
  const mine = open.filter((w) => matchesExpect(w, expect));
  if (document === undefined) return mine[0] ?? null;
  return mine.find((w) => titleShowsFile(w.title, document)) ?? null;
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

/** The desktop entry a window belongs to, by its WM_CLASS. */
export function entryOf(w: RawWindow, entries: readonly DesktopEntry[]): DesktopEntry | null {
  const instance = w.wmClass[0].toLowerCase();
  const klass = w.wmClass[1].toLowerCase();
  if (instance === "" && klass === "") return null;
  const matches = entries.filter((e) => {
    const classes = classesOf(e);
    return classes.includes(klass) || classes.includes(instance);
  });
  return matches.find((e) => !e.noDisplay) ?? matches[0] ?? null;
}

/**
 * What to call the window's app so a mode can open it again: its name in
 * the applications menu, else its window class, else its program.
 */
export function appNameOf(w: RawWindow, entries: readonly DesktopEntry[]): string {
  const entry = entryOf(w, entries);
  const name = entry?.name ?? (w.wmClass[1] || w.wmClass[0] || path.posix.basename(w.exe));
  return (name || "Unknown app").slice(0, 200);
}

export function toWindowInfo(
  w: RawWindow,
  monitors: readonly RawMonitor[],
  entries: readonly DesktopEntry[],
): WindowInfo | null {
  const monitor = monitorOf(w.rect, monitors);
  if (monitor === null || w.rect.width <= 0 || w.rect.height <= 0) return null;
  const title = w.title.trim().slice(0, 500);
  return {
    id: String(w.id),
    app: appNameOf(w, entries),
    ...(title === "" ? {} : { title }),
    monitorId: monitor.id,
    rect: { x: w.rect.x, y: w.rect.y, width: w.rect.width, height: w.rect.height },
  };
}

/** Within a few pixels on every edge: window managers round to their own grid. */
export function near(a: RawRect, b: RawRect, slack = 4): boolean {
  return (
    Math.abs(a.x - b.x) <= slack &&
    Math.abs(a.y - b.y) <= slack &&
    Math.abs(a.x + a.width - (b.x + b.width)) <= slack &&
    Math.abs(a.y + a.height - (b.y + b.height)) <= slack
  );
}

/** Whole pixels, keeping the far edges where they were. */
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

/** A placement that fills the work area is maximized instead, so the desktop treats it as full. */
export function fillsWorkArea(rect: RawRect, workArea: RawRect): boolean {
  return near(rect, workArea, 2);
}

export function placementKey(modeId: string, index: number, open: OpenTarget): string {
  return JSON.stringify([modeId, index, open]);
}
