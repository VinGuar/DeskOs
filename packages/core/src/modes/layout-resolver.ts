import type { Monitor, Placement, Rect, ResolvedMode } from "../os/os-adapter.ts";
import { type Mode, toOpenTarget, ZONES, type Zone } from "./mode.ts";

/**
 * The layout resolver (F2, M3-T01): a pure function from a mode and the desk
 * as it is now to exactly what opens where, in order. Adapters only carry
 * the result out. Design: DECISIONS.md "Layout resolver (M3-T01)".
 */

export interface ResolveOptions {
  /** The OS can switch virtual desktops or Spaces (the single-monitor path, F2). */
  virtualDesktops: boolean;
}

export interface ResolvedLayout {
  mode: ResolvedMode;
  /** How the layout was fitted to this desk, in words for the owner. Empty when it fit as written. */
  notes: string[];
}

export class NoMonitorsError extends Error {
  constructor() {
    super("no monitors to lay out on");
    this.name = "NoMonitorsError";
  }
}

/**
 * Monitors in the order layouts count them: the primary first, then left to
 * right, then top to bottom, then by id. Stable whatever order the OS lists
 * them in, so the same desk always gets the same layout.
 */
export function orderMonitors(monitors: readonly Monitor[]): Monitor[] {
  return [...monitors].sort(
    (a, b) =>
      Number(b.primary) - Number(a.primary) ||
      a.bounds.x - b.bounds.x ||
      a.bounds.y - b.bounds.y ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

function fractions(zone: Zone): readonly [number, number, number, number] {
  if (typeof zone === "string") return ZONES[zone];
  return [zone.x, zone.y, Math.min(1, zone.x + zone.width), Math.min(1, zone.y + zone.height)];
}

/** `Math.round` gives -0 for -0.5, which is not equal to 0 everywhere. Adding 0 makes it plain. */
function toPixel(value: number): number {
  return Math.round(value) + 0;
}

/**
 * A zone's rectangle in a work area, in whole pixels. Each edge is rounded
 * on its own, so zones that share an edge (left and right, the thirds) meet
 * exactly with no gap or overlap. Never smaller than one pixel.
 */
export function zoneRect(workArea: Rect, zone: Zone): Rect {
  const [fx0, fy0, fx1, fy1] = fractions(zone);
  const right = toPixel(workArea.x + workArea.width);
  const bottom = toPixel(workArea.y + workArea.height);
  const x0 = Math.min(toPixel(workArea.x + workArea.width * fx0), right - 1);
  const y0 = Math.min(toPixel(workArea.y + workArea.height * fy0), bottom - 1);
  const x1 = Math.max(toPixel(workArea.x + workArea.width * fx1), x0 + 1);
  const y1 = Math.max(toPixel(workArea.y + workArea.height * fy1), y0 + 1);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/**
 * Where layout monitor `n` (from 1) lands on a desk of `count` monitors:
 * the real monitor, and the virtual desktop when there are more layout
 * monitors than real ones. Monitor n goes to real monitor ((n - 1) mod count)
 * and desktop floor((n - 1) / count): one screen spreads the layout over
 * desktops 0, 1, 2...; two screens put monitors 3 and 4 on the second desktop.
 */
export function mapMonitor(n: number, count: number): { index: number; desktop: number } {
  return { index: (n - 1) % count, desktop: Math.floor((n - 1) / count) };
}

/**
 * Fits a mode to the desk. Placements keep the layout's order, and within
 * an entry the order of its `open` list. When the layout uses more monitors
 * than the desk has, the extra ones go to virtual desktops if the OS has
 * them, and otherwise share a real monitor (windows overlap); either way a
 * note says so. With every layout monitor present, no desktop is set and
 * nothing moves between desktops.
 */
export function resolveLayout(
  mode: Mode,
  monitors: readonly Monitor[],
  opts: ResolveOptions,
): ResolvedLayout {
  if (monitors.length === 0) throw new NoMonitorsError();
  const desk = orderMonitors(monitors);
  const used = Math.max(...mode.layout.map((e) => e.monitor));
  const overflow = used > desk.length;
  const useDesktops = overflow && opts.virtualDesktops;
  const notes: string[] = [];
  const noted = new Set<number>();
  const placements: Placement[] = [];
  for (const entry of mode.layout) {
    const { index, desktop } = mapMonitor(entry.monitor, desk.length);
    const monitor = desk[index] as Monitor;
    if (desktop > 0 && !noted.has(entry.monitor)) {
      noted.add(entry.monitor);
      notes.push(
        useDesktops
          ? `Monitor ${entry.monitor} is not connected: its windows open on desktop ${desktop + 1} of monitor ${index + 1}.`
          : `Monitor ${entry.monitor} is not connected and this system has no virtual desktops: its windows share monitor ${index + 1}.`,
      );
    }
    const rect = zoneRect(monitor.workArea, entry.zone);
    for (const open of entry.open) {
      placements.push({
        monitorId: monitor.id,
        ...(useDesktops ? { desktop } : {}),
        rect: { ...rect },
        open: toOpenTarget(open),
      });
    }
  }
  return { mode: { id: mode.id, placements }, notes };
}
