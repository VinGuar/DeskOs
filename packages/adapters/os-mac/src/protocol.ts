import { z } from "zod";

/**
 * What helper.m answers, checked before the adapter uses it. The protocol
 * itself (lines, ids, events) is @deskos/os-helper's. Rectangles are in
 * points, origin at the top left of the main screen, y down.
 */

const rect = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});
export type RawRect = z.output<typeof rect>;

export const rawMonitorSchema = z.object({
  /** The display's number, as a string. */
  id: z.string().min(1),
  name: z.string(),
  primary: z.boolean(),
  bounds: rect,
  /** Without the menu bar and the Dock. */
  workArea: rect,
  scale: z.number().positive(),
});
export type RawMonitor = z.output<typeof rawMonitorSchema>;

/**
 * A normal-layer window as Quartz lists it, with what the Accessibility API
 * adds when DeskOS may use it (`ax`). desk.ts decides which are app windows.
 */
export const rawWindowSchema = z.object({
  id: z.number().int().nonnegative(),
  pid: z.number().int(),
  /** The app's name as it calls itself (Code, for Visual Studio Code). */
  app: z.string(),
  bundleId: z.string(),
  bundlePath: z.string(),
  /** NSApplicationActivationPolicy: 0 regular, 1 accessory, 2 background only. */
  policy: z.number().int(),
  layer: z.number(),
  alpha: z.number(),
  /** On the current Space and not minimized or hidden. */
  onScreen: z.boolean(),
  rect,
  title: z.string(),
  ax: z.boolean().optional(),
  minimized: z.boolean().optional(),
  subrole: z.string().optional(),
  fullscreen: z.boolean().optional(),
  /** The file or folder the window shows (Finder, Terminal, document apps). */
  document: z.string().optional(),
});
export type RawWindow = z.output<typeof rawWindowSchema>;

export const windowListSchema = z.object({
  /** May DeskOS use the Accessibility API (System Settings, Privacy & Security). */
  trusted: z.boolean(),
  windowIds: z.boolean(),
  windows: z.array(rawWindowSchema),
});
export type WindowList = z.output<typeof windowListSchema>;

export const appInfoSchema = z.object({
  path: z.string().min(1),
  bundleId: z.string(),
  name: z.string(),
});
export type AppInfo = z.output<typeof appInfoSchema>;

export const launchedSchema = z.object({
  pid: z.number().int(),
  bundleId: z.string(),
});
