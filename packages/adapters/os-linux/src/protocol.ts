import { z } from "zod";

/**
 * What helper.py answers, checked before the adapter uses it. The protocol
 * itself (lines, ids, events) is @deskos/os-helper's. Rectangles are X11
 * screen pixels, origin at the top left of the whole screen, y down.
 */

const rect = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});
export type RawRect = z.output<typeof rect>;

export const rawMonitorSchema = z.object({
  /** The RandR monitor name (DP-1, eDP-1), stable for a port. */
  id: z.string().min(1),
  primary: z.boolean(),
  bounds: rect,
  /** Without panels and docks. */
  workArea: rect,
  scale: z.number().positive(),
});
export type RawMonitor = z.output<typeof rawMonitorSchema>;

/** A top-level window as the window manager lists it (EWMH). desk.ts decides which are app windows. */
export const rawWindowSchema = z.object({
  id: z.number().int().positive(),
  /** _NET_WM_PID; 0 when the app does not say. */
  pid: z.number().int().nonnegative(),
  /** WM_CLASS: instance and class (code and Code). */
  wmClass: z.tuple([z.string(), z.string()]),
  title: z.string(),
  /** _NET_WM_WINDOW_TYPE atom names; empty when the app sets none (a normal window). */
  types: z.array(z.string()),
  /** _NET_WM_STATE atom names. */
  states: z.array(z.string()),
  /** Its virtual desktop; -1 on all of them or unknown. */
  desktop: z.number().int(),
  /** Mapped and visible (false on another desktop with most window managers). */
  viewable: z.boolean(),
  /** Listed by a window manager (false on a bare X server). */
  managed: z.boolean(),
  /** What the owner sees: the frame included, GTK's shadows not. */
  rect,
  /** /proc/<pid>/exe, when readable. */
  exe: z.string(),
});
export type RawWindow = z.output<typeof rawWindowSchema>;

export const windowListSchema = z.object({
  windows: z.array(rawWindowSchema),
  desktop: z.number().int().nonnegative(),
  desktops: z.number().int().positive(),
  active: z.number().int().nonnegative(),
  managed: z.boolean(),
});
export type WindowList = z.output<typeof windowListSchema>;
