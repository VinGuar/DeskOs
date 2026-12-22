import type { OpenTarget, OsAdapter } from "../os/os-adapter.ts";
import { resolveLayout } from "./layout-resolver.ts";
import type { Mode, Zone } from "./mode.ts";

/**
 * Activating a mode (F2): read the desk, resolve the layout onto it, hand
 * the placements to the adapter, and say what happened to each one. Never
 * throws: anything the OS cannot do is a visible result (F2 AC3).
 */

export type ActivationStatus = "opened" | "partial" | "unsupported" | "failed";
export type ActivationItemStatus = "opened" | "unsupported" | "failed";

export interface ActivationItem {
  /** Index into the mode's layout. */
  readonly entry: number;
  readonly monitor: number;
  readonly zone: string;
  /** What it opens, in words. */
  readonly target: string;
  readonly status: ActivationItemStatus;
  readonly message?: string;
}

export interface ActivationResult {
  readonly modeId: string;
  readonly status: ActivationStatus;
  /** One sentence for the owner. */
  readonly message: string;
  /** How the layout was fitted to this desk (missing monitors and so on). */
  readonly notes: readonly string[];
  readonly items: readonly ActivationItem[];
}

export function describeOpen(target: OpenTarget): string {
  switch (target.kind) {
    case "app":
      return target.path === undefined ? target.app : `${target.app}: ${target.path}`;
    case "url":
      return target.url;
    case "folder":
      return `Folder ${target.path}`;
    case "terminal":
      return `Terminal in ${target.cwd}`;
    case "deskos":
      return `DeskOS ${target.view}`;
  }
}

export function zoneLabel(zone: Zone): string {
  return typeof zone === "string" ? zone : "custom";
}

function whole(modeId: string, status: "unsupported" | "failed", why: string): ActivationResult {
  const message =
    status === "unsupported"
      ? `Not supported on this OS: ${why}.`
      : `The mode did not open: ${why}.`;
  return { modeId, status, message, notes: [], items: [] };
}

function summary(items: readonly ActivationItem[]): { status: ActivationStatus; message: string } {
  const opened = items.filter((i) => i.status === "opened").length;
  const unsupported = items.filter((i) => i.status === "unsupported").length;
  const failed = items.length - opened - unsupported;
  if (opened === items.length)
    return { status: "opened", message: `Opened ${opened} of ${opened}.` };
  const parts = [`Opened ${opened} of ${items.length}.`];
  if (unsupported > 0) parts.push(`${unsupported} not supported on this OS.`);
  if (failed > 0) parts.push(`${failed} failed.`);
  const status: ActivationStatus = opened > 0 ? "partial" : failed === 0 ? "unsupported" : "failed";
  return { status, message: parts.join(" ") };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function activateMode(os: OsAdapter, mode: Mode): Promise<ActivationResult> {
  try {
    const caps = os.capabilities();
    if (!caps.windowLayout) return whole(mode.id, "unsupported", "opening and placing windows");
    if (!caps.monitors) return whole(mode.id, "unsupported", "reading the monitor layout");
    const monitors = await os.listMonitors();
    if (!monitors.ok) {
      return whole(
        mode.id,
        monitors.reason === "unsupported" ? "unsupported" : "failed",
        monitors.message,
      );
    }
    if (monitors.value.length === 0) return whole(mode.id, "failed", "no monitor is connected");
    const resolved = resolveLayout(mode, monitors.value, {
      virtualDesktops: caps.virtualDesktops,
    });
    const opened = await os.openMode(resolved.mode);
    if (!opened.ok) {
      const r = whole(
        mode.id,
        opened.reason === "unsupported" ? "unsupported" : "failed",
        opened.message,
      );
      return { ...r, notes: resolved.notes };
    }
    const byIndex = new Map(opened.value.map((p) => [p.index, p.result]));
    const items: ActivationItem[] = [];
    let index = 0;
    for (const [entryIndex, entry] of mode.layout.entries()) {
      for (const _ of entry.open) {
        const placement = resolved.mode.placements[index];
        const result = byIndex.get(index);
        index += 1;
        const base = {
          entry: entryIndex,
          monitor: entry.monitor,
          zone: zoneLabel(entry.zone),
          target: placement ? describeOpen(placement.open) : "?",
        };
        if (result === undefined) {
          items.push({ ...base, status: "failed", message: "the adapter did not report on it" });
        } else if (result.ok) {
          items.push({ ...base, status: "opened" });
        } else {
          items.push({ ...base, status: result.reason, message: result.message });
        }
      }
    }
    return { modeId: mode.id, ...summary(items), notes: resolved.notes, items };
  } catch (err) {
    return whole(mode.id, "failed", messageOf(err));
  }
}
