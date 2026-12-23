import { z } from "zod";

/**
 * Everything platform-specific sits behind this interface (SPEC 4.4). Core
 * never calls platform APIs. Design: DECISIONS.md "OsAdapter interface and
 * os-fake (M1-T09)".
 */
export type Platform = "mac" | "windows" | "linux" | "fake";

export interface OsCapabilities {
  hotkeys: boolean;
  /** Placing windows by monitor and rectangle. */
  windowLayout: boolean;
  /** Virtual desktops or Spaces, used for the single-monitor path. */
  virtualDesktops: boolean;
  monitors: boolean;
  notifications: boolean;
  focusWindow: boolean;
  /** Reading open windows and where they sit, for "save current layout". */
  windowList: boolean;
}

export type OsResult<T = void> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: "unsupported" | "failed"; readonly message: string };

export function ok<T>(value: T): OsResult<T>;
export function ok(): OsResult<void>;
export function ok<T>(value?: T): OsResult<T | undefined> {
  return { ok: true, value };
}

export function unsupported<T = never>(what: string, platform: Platform): OsResult<T> {
  return { ok: false, reason: "unsupported", message: `${what} is not supported on ${platform}` };
}

export function failed<T = never>(message: string): OsResult<T> {
  return { ok: false, reason: "failed", message };
}

export interface Disposable {
  dispose(): void;
}

export const rectSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().positive(),
  height: z.number().positive(),
});
export type Rect = z.output<typeof rectSchema>;

export const monitorSchema = z.object({
  id: z.string().min(1),
  primary: z.boolean(),
  /** Full bounds and the part not covered by taskbars or docks, in desktop coordinates. */
  bounds: rectSchema,
  workArea: rectSchema,
  scale: z.number().positive().default(1),
});
export type Monitor = z.output<typeof monitorSchema>;

/** What a placement opens. A DeskOS view opens in the browser shell. */
export const openTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("app"), app: z.string().min(1), path: z.string().optional() }),
  z.object({ kind: z.literal("url"), url: z.url() }),
  z.object({ kind: z.literal("folder"), path: z.string().min(1) }),
  z.object({ kind: z.literal("terminal"), cwd: z.string().min(1) }),
  z.object({ kind: z.literal("deskos"), view: z.string().min(1) }),
]);
export type OpenTarget = z.output<typeof openTargetSchema>;

export const placementSchema = z.object({
  monitorId: z.string().min(1),
  /** Virtual desktop or Space index, when the layout has more screens than the desk. */
  desktop: z.number().int().nonnegative().optional(),
  rect: rectSchema,
  open: openTargetSchema,
});
export type Placement = z.output<typeof placementSchema>;

/** Output of the layout resolver (M3-T01): exactly what to open where, in order. */
export const resolvedModeSchema = z.object({
  id: z.string().min(1),
  placements: z.array(placementSchema),
});
export type ResolvedMode = z.output<typeof resolvedModeSchema>;

export interface PlacementReport {
  readonly index: number;
  readonly result: OsResult<void>;
}

export interface WindowRef {
  /** Adapter-specific window handle or a match rule the adapter understands. */
  readonly id: string;
}

export const notificationSchema = z.object({
  title: z.string().min(1).max(200),
  body: z.string().max(2000).optional(),
  /** Replaces an earlier notification with the same tag, where the OS supports it. */
  tag: z.string().max(100).optional(),
});
export type OsNotification = z.output<typeof notificationSchema>;

/**
 * An open window, as far as the adapter can tell. `open` says how to bring
 * it back (a folder, a page, an app with a file) when the adapter knows;
 * otherwise only the app is reopened.
 */
export const windowInfoSchema = z.object({
  id: z.string().min(1),
  app: z.string().min(1).max(200),
  title: z.string().max(500).optional(),
  monitorId: z.string().min(1),
  desktop: z.number().int().nonnegative().optional(),
  rect: rectSchema,
  open: openTargetSchema.optional(),
});
export type WindowInfo = z.output<typeof windowInfoSchema>;

export interface OsAdapter {
  readonly platform: Platform;
  capabilities(): OsCapabilities;
  /** Where DeskOS keeps install-level config for this user. */
  configDir(): string;
  /**
   * Combo as parseHotkey accepts it, for example `Ctrl+Alt+1`. Async because
   * a real desk answers through a helper process: only the OS can say the
   * combo is free.
   */
  registerHotkey(combo: string, callback: () => void): Promise<OsResult<Disposable>>;
  /** Opens and places everything in order. One report per placement. */
  openMode(mode: ResolvedMode): Promise<OsResult<PlacementReport[]>>;
  focusWindow(ref: WindowRef): Promise<OsResult>;
  listMonitors(): Promise<OsResult<Monitor[]>>;
  /** Open, visible windows, front to back. Best effort. */
  listWindows(): Promise<OsResult<WindowInfo[]>>;
  /** Monitors added, removed, or rearranged. */
  onMonitorsChanged(callback: (monitors: Monitor[]) => void): Disposable;
  notify(notification: OsNotification): Promise<OsResult>;
  /**
   * Lets go of what the adapter holds (a helper process, its hotkeys).
   * Whoever made the adapter calls it, once, when done with it.
   */
  close?(): Promise<void>;
}

export const HOTKEY_MODIFIERS = ["Ctrl", "Alt", "Shift", "Meta"] as const;
export type HotkeyModifier = (typeof HOTKEY_MODIFIERS)[number];

export interface Hotkey {
  readonly modifiers: readonly HotkeyModifier[];
  readonly key: string;
  /** Canonical text: modifiers in a fixed order, then the key. */
  readonly combo: string;
}

const MODIFIER_ALIASES: Record<string, HotkeyModifier> = {
  ctrl: "Ctrl",
  control: "Ctrl",
  alt: "Alt",
  option: "Alt",
  opt: "Alt",
  shift: "Shift",
  meta: "Meta",
  cmd: "Meta",
  command: "Meta",
  super: "Meta",
  win: "Meta",
};

const NAMED_KEYS = new Set([
  "Space",
  "Enter",
  "Tab",
  "Escape",
  "Backspace",
  "Delete",
  "Up",
  "Down",
  "Left",
  "Right",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

/**
 * Parses `Ctrl+Alt+1` style combos. Needs at least one modifier (a bare key
 * would steal normal typing) and exactly one key: a letter, a digit, F1 to
 * F24, or a named key. Throws on anything else.
 */
export function parseHotkey(combo: string): Hotkey {
  const parts = combo
    .split("+")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const modifiers = new Set<HotkeyModifier>();
  let key: string | null = null;
  for (const part of parts) {
    const mod = MODIFIER_ALIASES[part.toLowerCase()];
    if (mod) {
      if (modifiers.has(mod)) throw new Error(`hotkey repeats ${mod}: ${combo}`);
      modifiers.add(mod);
      continue;
    }
    if (key !== null) throw new Error(`hotkey has more than one key: ${combo}`);
    key = normalizeKey(part);
    if (key === null) throw new Error(`hotkey key not recognized: ${part}`);
  }
  if (key === null) throw new Error(`hotkey has no key: ${combo}`);
  if (modifiers.size === 0) throw new Error(`hotkey needs a modifier: ${combo}`);
  const ordered = HOTKEY_MODIFIERS.filter((m) => modifiers.has(m));
  return Object.freeze({
    modifiers: Object.freeze(ordered),
    key,
    combo: [...ordered, key].join("+"),
  });
}

function normalizeKey(raw: string): string | null {
  if (/^[a-z0-9]$/i.test(raw)) return raw.toUpperCase();
  const f = /^f([1-9]|1[0-9]|2[0-4])$/i.exec(raw);
  if (f) return `F${f[1]}`;
  for (const named of NAMED_KEYS) if (named.toLowerCase() === raw.toLowerCase()) return named;
  return null;
}
