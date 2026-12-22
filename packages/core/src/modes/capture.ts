import type { Monitor, OpenTarget, WindowInfo } from "../os/os-adapter.ts";
import { orderMonitors } from "./layout-resolver.ts";
import {
  MAX_LAYOUT_MONITORS,
  type Mode,
  modeSchema,
  type OpenEntry,
  openEntrySchema,
  ZONE_NAMES,
  ZONES,
  type Zone,
} from "./mode.ts";

/**
 * "Save current layout as mode" (F2), best effort: open windows become a
 * draft mode the owner reviews before saving. Windows snap to a named zone
 * when they sit close to one; otherwise they keep their own fractions.
 * Monitor numbers follow the resolver's order, and a window on desktop d of
 * monitor i becomes monitor d * count + i + 1, the inverse of mapMonitor.
 */

export interface CaptureOptions {
  name?: string;
  /** How far, as a fraction of the work area, an edge may be from a named zone's. Default 0.03. */
  tolerance?: number;
}

export interface CaptureResult {
  /** Null when no window could be captured. */
  readonly mode: Mode | null;
  readonly captured: number;
  /** Windows left out: off every monitor, outside the layout limits, or not reopenable. */
  readonly skipped: number;
}

const MAX_ENTRIES = 50;
const MAX_OPEN = 20;

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, n));
}

/** The window's zone on its monitor's work area, or null when it is not on it. */
export function zoneOf(
  window: WindowInfo["rect"],
  monitor: Monitor,
  tolerance = 0.03,
): Zone | null {
  const wa = monitor.workArea;
  const left = clamp01((window.x - wa.x) / wa.width);
  const top = clamp01((window.y - wa.y) / wa.height);
  const right = clamp01((window.x + window.width - wa.x) / wa.width);
  const bottom = clamp01((window.y + window.height - wa.y) / wa.height);
  if (right - left <= 0.001 || bottom - top <= 0.001) return null;
  for (const name of ZONE_NAMES) {
    const [l, t, r, b] = ZONES[name];
    if (
      Math.abs(l - left) <= tolerance &&
      Math.abs(t - top) <= tolerance &&
      Math.abs(r - right) <= tolerance &&
      Math.abs(b - bottom) <= tolerance
    ) {
      return name;
    }
  }
  const x = round(left);
  const y = round(top);
  return {
    x,
    y,
    width: Math.max(0.001, Math.min(round(right - left), round(1 - x))),
    height: Math.max(0.001, Math.min(round(bottom - top), round(1 - y))),
  };
}

/** The config's short form of what to reopen, or null when it would not validate. */
export function toOpenEntry(window: WindowInfo): OpenEntry | null {
  const target: OpenTarget = window.open ?? { kind: "app", app: window.app };
  let entry: OpenEntry;
  switch (target.kind) {
    case "app":
      entry =
        target.path === undefined ? { app: target.app } : { app: target.app, path: target.path };
      break;
    case "url":
      entry = { url: target.url };
      break;
    case "folder":
      entry = { folder: target.path };
      break;
    case "terminal":
      entry = { terminal: target.cwd };
      break;
    case "deskos":
      entry = { deskos: target.view };
      break;
  }
  if (openEntrySchema.safeParse(entry).success) return entry;
  // A page DeskOS will not reopen (file: and the like): fall back to the app.
  const app = { app: window.app };
  return openEntrySchema.safeParse(app).success ? app : null;
}

function sameZone(a: Zone, b: Zone): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function captureLayout(
  id: string,
  windows: readonly WindowInfo[],
  monitors: readonly Monitor[],
  opts: CaptureOptions = {},
): CaptureResult {
  const desk = orderMonitors(monitors);
  const position = new Map(desk.map((m, i) => [m.id, i]));
  const entries: { monitor: number; zone: Zone; open: OpenEntry[]; keys: Set<string> }[] = [];
  let captured = 0;
  let skipped = 0;
  // Front to back in, back to front out: the front window opens last and ends on top.
  for (const w of [...windows].reverse()) {
    const index = position.get(w.monitorId);
    const monitor = index === undefined ? undefined : desk[index];
    const zone = monitor ? zoneOf(w.rect, monitor, opts.tolerance) : null;
    const open = toOpenEntry(w);
    const number = index === undefined ? 0 : (w.desktop ?? 0) * desk.length + index + 1;
    if (zone === null || open === null || number < 1 || number > MAX_LAYOUT_MONITORS) {
      skipped += 1;
      continue;
    }
    let entry = entries.find((e) => e.monitor === number && sameZone(e.zone, zone));
    if (!entry) {
      if (entries.length >= MAX_ENTRIES) {
        skipped += 1;
        continue;
      }
      entry = { monitor: number, zone, open: [], keys: new Set() };
      entries.push(entry);
    }
    const key = JSON.stringify(open);
    if (entry.keys.has(key)) {
      // The same thing twice in one place: once is enough.
      captured += 1;
      continue;
    }
    if (entry.open.length >= MAX_OPEN) {
      skipped += 1;
      continue;
    }
    entry.keys.add(key);
    entry.open.push(open);
    captured += 1;
  }
  if (entries.length === 0) return { mode: null, captured: 0, skipped };
  entries.sort((a, b) => a.monitor - b.monitor);
  const mode = modeSchema.parse({
    id,
    ...(opts.name === undefined ? {} : { name: opts.name }),
    layout: entries.map((e) => ({ monitor: e.monitor, zone: e.zone, open: e.open })),
  });
  return { mode, captured, skipped };
}
