import { z } from "zod";

/**
 * What helper.cs answers, checked before the adapter uses it. The protocol
 * itself (lines, ids, events) is @deskos/os-helper's.
 */

const rect = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});
export type RawRect = z.output<typeof rect>;

export const rawMonitorSchema = z.object({
  id: z.string().min(1),
  primary: z.boolean(),
  bounds: rect,
  workArea: rect,
  dpi: z.number().positive(),
});
export type RawMonitor = z.output<typeof rawMonitorSchema>;

/** A visible top-level window, as Win32 sees it. desk.ts decides which are app windows. */
export const rawWindowSchema = z.object({
  hwnd: z.number().int().positive(),
  title: z.string(),
  className: z.string(),
  style: z.number(),
  exStyle: z.number(),
  owned: z.boolean(),
  cloaked: z.boolean(),
  minimized: z.boolean(),
  maximized: z.boolean(),
  pid: z.number().int().nonnegative(),
  process: z.string().optional(),
  exe: z.string().optional(),
  aumid: z.string().optional(),
  rect,
  monitor: z.string(),
  folder: z.string().optional(),
});
export type RawWindow = z.output<typeof rawWindowSchema>;

/** A Start menu entry: what it is called, the id to launch it by, its .exe when known. */
export const rawAppSchema = z.object({
  name: z.string().min(1),
  id: z.string().min(1),
  exe: z.string().optional(),
});
export type RawApp = z.output<typeof rawAppSchema>;

export const defaultBrowserSchema = z.object({
  progId: z.string().nullable(),
  command: z.string().nullable(),
});
export type DefaultBrowser = z.output<typeof defaultBrowserSchema>;
