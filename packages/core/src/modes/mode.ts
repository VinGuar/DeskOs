import { z } from "zod";
import { type OpenTarget, openTargetSchema, parseHotkey } from "../os/os-adapter.ts";

/**
 * A mode (F2): a named layout of what opens on which monitor and zone. Same
 * shape as the workspace config in SPEC 4.7. Monitors are numbered from 1 in
 * the layout; the resolver maps them onto the real desk. Design: DECISIONS.md
 * "Layout resolver (M3-T01)".
 */

/** Layout monitors, counted from 1. More than any real desk; the rest go to desktops. */
export const MAX_LAYOUT_MONITORS = 16;

/** Named zones as fractions of a monitor's work area: left, top, right, bottom. */
export const ZONES = {
  full: [0, 0, 1, 1],
  left: [0, 0, 1 / 2, 1],
  right: [1 / 2, 0, 1, 1],
  top: [0, 0, 1, 1 / 2],
  bottom: [0, 1 / 2, 1, 1],
  "top-left": [0, 0, 1 / 2, 1 / 2],
  "top-right": [1 / 2, 0, 1, 1 / 2],
  "bottom-left": [0, 1 / 2, 1 / 2, 1],
  "bottom-right": [1 / 2, 1 / 2, 1, 1],
  "left-third": [0, 0, 1 / 3, 1],
  "center-third": [1 / 3, 0, 2 / 3, 1],
  "right-third": [2 / 3, 0, 1, 1],
  "left-two-thirds": [0, 0, 2 / 3, 1],
  "right-two-thirds": [1 / 3, 0, 1, 1],
} as const satisfies Record<string, readonly [number, number, number, number]>;
export type ZoneName = keyof typeof ZONES;
export const ZONE_NAMES = Object.keys(ZONES) as [ZoneName, ...ZoneName[]];

const fraction = z.number().min(0).max(1);

/** A named zone, or a custom one as fractions of the work area. */
export const zoneSchema = z.union([
  z.enum(ZONE_NAMES),
  z
    .object({ x: fraction, y: fraction, width: fraction.gt(0), height: fraction.gt(0) })
    .strict()
    .refine((r) => r.x + r.width <= 1 + 1e-9 && r.y + r.height <= 1 + 1e-9, {
      message: "a custom zone must fit inside the monitor",
    }),
]);
export type Zone = z.output<typeof zoneSchema>;

/** Web pages only. A mode never opens `file:`, `javascript:` or other schemes as a URL. */
const webUrl = z.url().refine((u) => /^https?:\/\//i.test(u), {
  message: "only http and https addresses",
});

/**
 * What to open, in the config's short form (SPEC 4.7): `{ app, path? }`,
 * `{ app: "terminal", cwd }`, `{ url }`, `{ folder }`, `{ terminal }` (a
 * cwd), `{ deskos }` (a view). The adapter's own form (`{ kind, ... }`) is
 * accepted too.
 */
export const openEntrySchema = z.union([
  openTargetSchema.refine((t) => t.kind !== "url" || /^https?:\/\//i.test(t.url), {
    message: "only http and https addresses",
  }),
  z.object({ app: z.literal("terminal"), cwd: z.string().min(1).max(1000) }).strict(),
  z
    .object({ app: z.string().min(1).max(200), path: z.string().min(1).max(1000).optional() })
    .strict(),
  z.object({ url: webUrl }).strict(),
  z.object({ folder: z.string().min(1).max(1000) }).strict(),
  z.object({ terminal: z.string().min(1).max(1000) }).strict(),
  z.object({ deskos: z.string().min(1).max(100) }).strict(),
]);
export type OpenEntry = z.input<typeof openEntrySchema>;

export const layoutEntrySchema = z
  .object({
    monitor: z.number().int().min(1).max(MAX_LAYOUT_MONITORS),
    zone: zoneSchema.default("full"),
    open: z.array(openEntrySchema).min(1).max(20),
  })
  .strict();
export type LayoutEntry = z.output<typeof layoutEntrySchema>;

export const modeSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
    name: z.string().min(1).max(100).optional(),
    layout: z.array(layoutEntrySchema).min(1).max(50),
    hotkey: z
      .string()
      .max(60)
      .refine(
        (combo) => {
          try {
            parseHotkey(combo);
            return true;
          } catch {
            return false;
          }
        },
        { message: "not a hotkey such as Ctrl+Alt+1" },
      )
      .optional(),
  })
  .strict();
export type Mode = z.output<typeof modeSchema>;
export type ModeInput = z.input<typeof modeSchema>;

/** The adapter's form of an open entry. */
export function toOpenTarget(entry: z.output<typeof openEntrySchema>): OpenTarget {
  if ("kind" in entry) return entry;
  if ("url" in entry) return { kind: "url", url: entry.url };
  if ("folder" in entry) return { kind: "folder", path: entry.folder };
  if ("terminal" in entry) return { kind: "terminal", cwd: entry.terminal };
  if ("deskos" in entry) return { kind: "deskos", view: entry.deskos };
  if ("cwd" in entry) return { kind: "terminal", cwd: entry.cwd };
  return entry.path === undefined
    ? { kind: "app", app: entry.app }
    : { kind: "app", app: entry.app, path: entry.path };
}
