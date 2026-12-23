import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  type ActivationView,
  type DaemonClient,
  DaemonError,
  type DeskView,
  type HotkeyStateView,
  type ModeEntryView,
  type ModeView,
  type ZoneView,
} from "../api/client.ts";
import type { EventStream } from "../api/event-stream.ts";
import { count } from "./format.ts";
import { Icon, type IconName } from "./icons.tsx";
import type { Tone } from "./job-state.ts";
import { EmptyState, PageHeader, StatusDot } from "./ui.tsx";

/**
 * Modes (F2, M3-T06): the list, the editor, "save current layout", and what
 * happened when a mode opened. A mode opens apps, folders, pages, and
 * terminals, each on a screen and in a zone of it. The daemon checks every
 * mode it saves; this file helps the owner write one and shows the answer.
 * Opening is always the owner's click or hotkey. DECISIONS.md "Modes UI".
 */

// ---------------------------------------------------------------- zones

/** Same fractions as ZONES in core's modes/mode.ts: left, top, right, bottom. */
const ZONE_RECTS = {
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
export type ZoneName = keyof typeof ZONE_RECTS;
type Fractions = readonly [number, number, number, number];

export const ZONE_CHOICES: readonly { id: ZoneName; label: string }[] = [
  { id: "full", label: "Full screen" },
  { id: "left", label: "Left half" },
  { id: "right", label: "Right half" },
  { id: "top", label: "Top half" },
  { id: "bottom", label: "Bottom half" },
  { id: "top-left", label: "Top left quarter" },
  { id: "top-right", label: "Top right quarter" },
  { id: "bottom-left", label: "Bottom left quarter" },
  { id: "bottom-right", label: "Bottom right quarter" },
  { id: "left-third", label: "Left third" },
  { id: "center-third", label: "Middle third" },
  { id: "right-third", label: "Right third" },
  { id: "left-two-thirds", label: "Left two thirds" },
  { id: "right-two-thirds", label: "Right two thirds" },
];

/** Where the next place goes after one in this zone: the other side. */
const NEXT_ZONE: Partial<Record<string, ZoneName>> = {
  left: "right",
  right: "left",
  top: "bottom",
  bottom: "top",
  "top-left": "top-right",
  "top-right": "bottom-left",
  "bottom-left": "bottom-right",
  "bottom-right": "top-left",
  "left-third": "center-third",
  "center-third": "right-third",
  "right-third": "left-third",
  "left-two-thirds": "right-third",
  "right-two-thirds": "left-third",
};

export function zoneText(zone: ZoneView): string {
  if (typeof zone !== "string" || zone === "custom") return "Custom area";
  return ZONE_CHOICES.find((z) => z.id === zone)?.label ?? zone;
}

export function zoneFractions(zone: ZoneView): Fractions {
  if (typeof zone !== "string") {
    return [zone.x, zone.y, zone.x + zone.width, zone.y + zone.height];
  }
  return (ZONE_RECTS as Record<string, Fractions>)[zone] ?? ZONE_RECTS.full;
}

// ---------------------------------------------------------------- what opens

export type OpenKind = "app" | "url" | "folder" | "terminal" | "deskos";

export interface OpenKindInfo {
  id: OpenKind;
  label: string;
  icon: IconName;
  /** The name of the main field. */
  field: string;
  placeholder: string;
}

export const OPEN_KINDS: readonly [OpenKindInfo, ...OpenKindInfo[]] = [
  { id: "app", label: "App", icon: "app", field: "App", placeholder: "Visual Studio Code" },
  {
    id: "url",
    label: "Web page",
    icon: "globe",
    field: "Address",
    placeholder: "https://example.com",
  },
  { id: "folder", label: "Folder", icon: "folder", field: "Folder", placeholder: "~/Documents" },
  {
    id: "terminal",
    label: "Terminal",
    icon: "terminal",
    field: "Starts in",
    placeholder: "~/projects/site",
  },
  { id: "deskos", label: "DeskOS view", icon: "layout", field: "View", placeholder: "" },
];

export function kindInfo(kind: OpenKind): OpenKindInfo {
  return OPEN_KINDS.find((k) => k.id === kind) ?? OPEN_KINDS[0];
}

/** One thing a place opens, as the editor holds it. */
export interface DraftOpen {
  kind: OpenKind;
  /** The app, the address, the folder, the terminal's folder, or the DeskOS view. */
  value: string;
  /** For an app: a file or folder to open with it. Optional. */
  file: string;
}

const text = (v: unknown): string => (typeof v === "string" ? v : "");

/** Any open entry the daemon accepts (short or adapter form) as an editor line. */
export function openFromEntry(entry: Readonly<Record<string, unknown>>): DraftOpen {
  switch (entry.kind) {
    case "app":
      return { kind: "app", value: text(entry.app), file: text(entry.path) };
    case "url":
      return { kind: "url", value: text(entry.url), file: "" };
    case "folder":
      return { kind: "folder", value: text(entry.path), file: "" };
    case "terminal":
      return { kind: "terminal", value: text(entry.cwd), file: "" };
    case "deskos":
      return { kind: "deskos", value: text(entry.view), file: "" };
  }
  if ("url" in entry) return { kind: "url", value: text(entry.url), file: "" };
  if ("folder" in entry) return { kind: "folder", value: text(entry.folder), file: "" };
  if ("terminal" in entry) return { kind: "terminal", value: text(entry.terminal), file: "" };
  if ("deskos" in entry) return { kind: "deskos", value: text(entry.deskos), file: "" };
  if ("cwd" in entry) return { kind: "terminal", value: text(entry.cwd), file: "" };
  return { kind: "app", value: text(entry.app), file: text(entry.path) };
}

/** The config's short form, which is what a saved mode keeps. */
export function entryFromOpen(o: DraftOpen): Record<string, string> {
  const value = o.value.trim();
  switch (o.kind) {
    case "app": {
      const file = o.file.trim();
      return file ? { app: value, path: file } : { app: value };
    }
    case "url":
      return { url: value };
    case "folder":
      return { folder: value };
    case "terminal":
      return { terminal: value };
    case "deskos":
      return { deskos: value };
  }
}

function lastPart(p: string): string {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

export interface ViewChoice {
  id: string;
  label: string;
}

/** A short name for a line: the app, the site, the folder's name. */
export function openLabel(o: DraftOpen, views: readonly ViewChoice[] = []): string {
  switch (o.kind) {
    case "app":
      return o.file ? `${o.value}: ${lastPart(o.file)}` : o.value;
    case "url":
      try {
        return new URL(o.value).host || o.value;
      } catch {
        return o.value;
      }
    case "folder":
      return lastPart(o.value);
    case "terminal":
      return `Terminal in ${lastPart(o.value)}`;
    case "deskos": {
      const view = views.find((v) => v.id === o.value)?.label;
      return `DeskOS ${view ?? `${o.value.charAt(0).toUpperCase()}${o.value.slice(1)}`}`;
    }
  }
}

/** The DeskOS views a mode can open, named as this workspace names them. */
export function deskosViews(jobs: string): ViewChoice[] {
  return [
    { id: "home", label: "Home" },
    { id: "jobs", label: jobs },
    { id: "approvals", label: "Approvals" },
    { id: "modes", label: "Modes" },
    { id: "audit", label: "Audit log" },
  ];
}

// ---------------------------------------------------------------- hotkeys

const MODIFIERS = ["Ctrl", "Alt", "Shift", "Meta"] as const;
type Modifier = (typeof MODIFIERS)[number];

const MODIFIER_ALIASES: Record<string, Modifier> = {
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

const NAMED_KEYS = [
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
];

function normalizeKey(raw: string): string | null {
  if (/^[a-z0-9]$/i.test(raw)) return raw.toUpperCase();
  const f = /^f([1-9]|1[0-9]|2[0-4])$/i.exec(raw);
  if (f) return `F${f[1]}`;
  return NAMED_KEYS.find((k) => k.toLowerCase() === raw.toLowerCase()) ?? null;
}

/** Canonical text for a combo, by the same rules as `parseHotkey` in core; null when invalid. */
export function normalizeCombo(combo: string): string | null {
  const mods = new Set<Modifier>();
  let key: string | null = null;
  for (const part of combo.split("+")) {
    const raw = part.trim();
    if (raw.length === 0) continue;
    const mod = MODIFIER_ALIASES[raw.toLowerCase()];
    if (mod) {
      if (mods.has(mod)) return null;
      mods.add(mod);
      continue;
    }
    if (key !== null) return null;
    key = normalizeKey(raw);
    if (key === null) return null;
  }
  if (key === null || mods.size === 0) return null;
  return [...MODIFIERS.filter((m) => mods.has(m)), key].join("+");
}

const CODE_KEYS: Record<string, string> = {
  Space: "Space",
  Enter: "Enter",
  NumpadEnter: "Enter",
  Tab: "Tab",
  Escape: "Escape",
  Backspace: "Backspace",
  Delete: "Delete",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
};

/** The key a physical key code stands for, ignoring the keyboard layout. */
export function keyFromCode(code: string): string | null {
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter) return letter[1] ?? null;
  const digit = /^(?:Digit|Numpad)([0-9])$/.exec(code);
  if (digit) return digit[1] ?? null;
  const fn = /^F([1-9]|1[0-9]|2[0-4])$/.exec(code);
  if (fn) return `F${fn[1]}`;
  return CODE_KEYS[code] ?? null;
}

export interface KeyPress {
  code: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
}

export type ComboRead =
  | { status: "ok"; combo: string }
  | { status: "waiting" }
  | { status: "invalid"; message: string };

/**
 * A hotkey from a key press. Mode hotkeys work in every app, so the key
 * needs Ctrl, Alt, or the Windows or Command key with it; Shift alone is
 * only enough for F1 to F24, or normal typing would stop working.
 */
export function comboFromKey(e: KeyPress): ComboRead {
  if (/^(?:Control|Alt|Shift|Meta|OS)(?:Left|Right)?$/.test(e.code)) return { status: "waiting" };
  const key = keyFromCode(e.code);
  if (key === null) {
    return { status: "invalid", message: "Use a letter, a digit, F1 to F24, or an arrow key." };
  }
  const held: Record<Modifier, boolean> = {
    Ctrl: e.ctrlKey,
    Alt: e.altKey,
    Shift: e.shiftKey,
    Meta: e.metaKey,
  };
  const mods = MODIFIERS.filter((m) => held[m]);
  if (mods.length === 0) {
    return {
      status: "invalid",
      message: "Hold Ctrl, Alt, or the Windows or Command key while you press it.",
    };
  }
  if (!e.ctrlKey && !e.altKey && !e.metaKey && !/^F\d+$/.test(key)) {
    return {
      status: "invalid",
      message:
        "Shift alone would take over normal typing. Add Ctrl, Alt, or the Windows or Command key.",
    };
  }
  return { status: "ok", combo: [...mods, key].join("+") };
}

/** A combo in the words this computer's keyboard uses. */
export function comboLabel(combo: string, platform: string): string {
  const names: Partial<Record<string, string>> =
    platform === "mac"
      ? { Ctrl: "Control", Alt: "Option", Meta: "Cmd" }
      : platform === "windows"
        ? { Meta: "Win" }
        : platform === "linux"
          ? { Meta: "Super" }
          : {};
  return (normalizeCombo(combo) ?? combo)
    .split("+")
    .map((p) => names[p] ?? p)
    .join("+");
}

/** Why a mode's hotkey is not working, or null when it works (or the mode has none). */
export function hotkeyNote(state: HotkeyStateView | null): { tone: Tone; text: string } | null {
  if (state === null) return null;
  switch (state.status) {
    case "bound":
      return null;
    case "unsupported":
      return { tone: "neutral", text: "Hotkeys are not supported on this OS yet" };
    case "conflict":
      return { tone: "attention", text: state.message ?? "Another mode has this hotkey" };
    case "failed":
      return {
        tone: "danger",
        text: state.message ? `Hotkey not set: ${state.message}` : "The hotkey could not be set",
      };
  }
}

// ---------------------------------------------------------------- drafts

export interface DraftPlace {
  /** Layout screen, from 1 (the main screen). */
  monitor: number;
  zone: ZoneView;
  items: DraftOpen[];
}

export interface ModeDraft {
  /** Id of the saved mode being edited; null for a new mode. */
  editing: string | null;
  name: string;
  /** Canonical combo, or "" for none. */
  hotkey: string;
  places: DraftPlace[];
}

export function modeName(mode: Pick<ModeView, "id" | "name">): string {
  return mode.name?.trim() || mode.id;
}

export function modeSummary(mode: ModeView): string {
  const items = mode.layout.reduce((n, e) => n + e.open.length, 0);
  const screens = new Set(mode.layout.map((e) => e.monitor)).size;
  return `${count(items, "window")} on ${count(screens, "screen")}`;
}

function blankOpen(): DraftOpen {
  return { kind: "app", value: "", file: "" };
}

export function emptyDraft(): ModeDraft {
  return {
    editing: null,
    name: "",
    hotkey: "",
    places: [{ monitor: 1, zone: "full", items: [blankOpen()] }],
  };
}

export function draftFromMode(mode: ModeView, editing: string | null): ModeDraft {
  return {
    editing,
    name: modeName(mode),
    hotkey: mode.hotkey ? (normalizeCombo(mode.hotkey) ?? mode.hotkey) : "",
    places: mode.layout.map((e) => ({
      monitor: e.monitor,
      zone: e.zone,
      items: e.open.map(openFromEntry),
    })),
  };
}

/** A place after the last one: same screen, the other side when there is one. */
export function nextPlace(places: readonly DraftPlace[]): DraftPlace {
  const last = places[places.length - 1];
  const zone = last && typeof last.zone === "string" ? (NEXT_ZONE[last.zone] ?? "full") : "full";
  return { monitor: last?.monitor ?? 1, zone, items: [blankOpen()] };
}

/** What the daemon gets. It validates everything again. */
export function modeFromDraft(draft: ModeDraft, id: string): Record<string, unknown> {
  const name = draft.name.trim();
  return {
    id,
    ...(name ? { name } : {}),
    ...(draft.hotkey ? { hotkey: draft.hotkey } : {}),
    layout: draft.places.map((p) => ({
      monitor: p.monitor,
      zone: p.zone,
      open: p.items.map(entryFromOpen),
    })),
  };
}

/** A mode id from its name: lowercase letters, digits, and dashes. */
export function slugify(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  return slug || "mode";
}

export function uniqueId(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const id = `${base.slice(0, 64 - suffix.length).replace(/-+$/, "")}${suffix}`;
    if (!taken.has(id)) return id;
  }
}

function isWebAddress(value: string): boolean {
  if (!/^https?:\/\/\S+$/i.test(value)) return false;
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

/** What stops the draft from saving, in the owner's words. Empty when it can be sent. */
export function draftProblems(draft: ModeDraft, modes: readonly ModeEntryView[]): string[] {
  const problems: string[] = [];
  const name = draft.name.trim();
  if (name.length === 0) problems.push("Give the mode a name.");
  else if (name.length > 100) problems.push("Keep the name under 100 characters.");
  if (draft.places.length === 0) problems.push("Add at least one place.");
  if (draft.places.length > 50) problems.push("A mode can have at most 50 places.");
  draft.places.forEach((place, i) => {
    const where = `Place ${i + 1}`;
    if (place.items.length === 0)
      problems.push(`${where} opens nothing. Add something or remove it.`);
    if (place.items.length > 20) problems.push(`${where} opens more than 20 things.`);
    if (place.items.some((o) => o.value.trim().length === 0)) {
      problems.push(`${where} has an empty line. Fill it in or remove it.`);
    }
    for (const o of place.items) {
      const value = o.value.trim();
      if (o.kind === "url" && value.length > 0 && !isWebAddress(value)) {
        problems.push(`${value} is not a web address. Start it with https://`);
      }
    }
  });
  if (draft.hotkey) {
    const mine = normalizeCombo(draft.hotkey);
    const holder = modes.find(
      (m) =>
        m.mode.id !== draft.editing &&
        m.mode.hotkey !== undefined &&
        normalizeCombo(m.mode.hotkey) === mine,
    );
    if (holder) problems.push(`${draft.hotkey} already opens ${modeName(holder.mode)}.`);
  }
  return problems;
}

export function modeErrorText(err: unknown): string {
  if (!(err instanceof DaemonError)) return "Request failed.";
  switch (err.code) {
    case "invalid_mode":
      return err.detail ? `The mode was not saved: ${err.detail}` : "The mode was not saved.";
    case "mode_exists":
      return "A mode with that name already exists. Pick another name.";
    case "hotkey_taken":
      return err.detail ? `That hotkey is taken: ${err.detail}.` : "That hotkey is taken.";
    case "too_many_modes":
      return "This workspace has as many modes as it can hold. Delete one first.";
    case "config_mode":
      return "That mode comes from config.json. Edit it there, or make a copy.";
    case "unknown_mode":
      return "That mode no longer exists.";
    case "modes_unreadable":
      return "This workspace's .deskos/modes.json is not valid. Fix or delete that file.";
    default:
      return `Request failed (${err.code}).`;
  }
}

// ---------------------------------------------------------------- results

type ActivationStatus = ActivationView["status"];

export function activationTone(status: ActivationStatus): Tone {
  switch (status) {
    case "opened":
      return "ok";
    case "partial":
      return "attention";
    case "unsupported":
      return "neutral";
    case "failed":
      return "danger";
  }
}

export function itemStatusText(status: ActivationView["items"][number]["status"]): string {
  switch (status) {
    case "opened":
      return "Opened";
    case "unsupported":
      return "Not supported on this OS";
    case "failed":
      return "Failed";
  }
}

/** The last thing that happened: a mode opened from here, by hotkey, or a refusal. */
export type ModeNotice =
  | { kind: "result"; id: string; result: ActivationView }
  | { kind: "hotkey"; id: string; status: ActivationStatus; message: string }
  | { kind: "error"; message: string };

export function noticeText(notice: ModeNotice, nameOf: (id: string) => string): string {
  switch (notice.kind) {
    case "result":
      return `${nameOf(notice.id)}: ${notice.result.message}`;
    case "hotkey":
      return `${nameOf(notice.id)}, by hotkey: ${notice.message}`;
    case "error":
      return notice.message;
  }
}

function noticeStatus(notice: ModeNotice): ActivationStatus {
  if (notice.kind === "result") return notice.result.status;
  if (notice.kind === "hotkey") return notice.status;
  return "failed";
}

// ---------------------------------------------------------------- state

export interface ModeEditorState {
  draft: ModeDraft;
  /** Shown after a save that did not go through. */
  problems: string[];
  /** Set when the draft came from "save current layout". */
  captured: { captured: number; skipped: number } | null;
}

export interface ModesState {
  /** Null while loading. */
  modes: ModeEntryView[] | null;
  desk: DeskView | null;
  error: string | null;
  notice: ModeNotice | null;
  /** `open:<id>`, `delete:<id>`, `capture`, or `save`. */
  busy: string | null;
  editor: ModeEditorState | null;
}

export interface ModesController {
  state: ModesState;
  nameOf: (id: string) => string;
  activate: (id: string) => Promise<void>;
  startNew: () => void;
  startEdit: (entry: ModeEntryView) => void;
  startCopy: (entry: ModeEntryView) => void;
  capture: () => Promise<void>;
  change: (draft: ModeDraft) => void;
  cancel: () => void;
  save: () => Promise<void>;
  remove: (id: string) => Promise<void>;
  dismiss: () => void;
}

const CAPTURE_ID = "current-layout";

const EMPTY: ModesState = {
  modes: null,
  desk: null,
  error: null,
  notice: null,
  busy: null,
  editor: null,
};

export function useModes(opts: {
  client: DaemonClient;
  stream: EventStream | null;
  workspaceId: string | null;
  /** Gets every refusal; the shell acts on a rejected token. */
  onUnauthorized: (err: unknown) => void;
  initial?: Partial<ModesState>;
}): ModesController {
  const { client, stream, workspaceId, onUnauthorized } = opts;
  const [state, setState] = useState<ModesState>(() => ({ ...EMPTY, ...opts.initial }));
  const current = useRef(state);
  const ws = useRef(workspaceId);

  useEffect(() => {
    current.current = state;
  }, [state]);

  const patch = useCallback((p: Partial<ModesState>) => setState((s) => ({ ...s, ...p })), []);

  const explain = useCallback(
    (err: unknown): string => {
      if (err instanceof DaemonError && err.status === 401) onUnauthorized(err);
      return modeErrorText(err);
    },
    [onUnauthorized],
  );

  const load = useCallback(
    async (id: string) => {
      try {
        const r = await client.modes(id);
        if (ws.current === id) patch({ modes: r.modes, desk: r.desk, error: null });
      } catch (err) {
        if (ws.current === id) patch({ modes: [], error: explain(err) });
      }
    },
    [client, patch, explain],
  );

  useEffect(() => {
    ws.current = workspaceId;
    setState({ ...EMPTY });
    if (workspaceId === null) return;
    void load(workspaceId);
    if (!stream) return;
    return stream.subscribe(workspaceId, ["mode.*"], (event) => {
      if (event.topic !== "mode.activated") return;
      const p = (event.payload ?? {}) as Record<string, unknown>;
      // A click in this UI already shows its full result.
      if (p.trigger !== "hotkey" || typeof p.mode_id !== "string") return;
      const status = p.status;
      if (
        status !== "opened" &&
        status !== "partial" &&
        status !== "unsupported" &&
        status !== "failed"
      ) {
        return;
      }
      const notice: ModeNotice = {
        kind: "hotkey",
        id: p.mode_id,
        status,
        message: typeof p.message === "string" ? p.message : "",
      };
      patch({ notice });
    });
  }, [workspaceId, stream, load, patch]);

  const nameOf = useCallback(
    (id: string) => {
      const found = state.modes?.find((m) => m.mode.id === id);
      return found ? modeName(found.mode) : id;
    },
    [state.modes],
  );

  const activate = useCallback(
    async (id: string) => {
      const at = ws.current;
      if (at === null) return;
      patch({ busy: `open:${id}` });
      try {
        const result = await client.activateMode(at, id);
        if (ws.current === at) patch({ busy: null, notice: { kind: "result", id, result } });
      } catch (err) {
        if (ws.current === at)
          patch({ busy: null, notice: { kind: "error", message: explain(err) } });
      }
    },
    [client, patch, explain],
  );

  const startNew = useCallback(() => {
    patch({ editor: { draft: emptyDraft(), problems: [], captured: null }, notice: null });
  }, [patch]);

  const startEdit = useCallback(
    (entry: ModeEntryView) => {
      const draft = draftFromMode(entry.mode, entry.mode.id);
      patch({ editor: { draft, problems: [], captured: null }, notice: null });
    },
    [patch],
  );

  const startCopy = useCallback(
    (entry: ModeEntryView) => {
      const draft: ModeDraft = {
        ...draftFromMode(entry.mode, null),
        name: `${modeName(entry.mode)} copy`,
        // The original keeps its hotkey.
        hotkey: "",
      };
      patch({ editor: { draft, problems: [], captured: null }, notice: null });
    },
    [patch],
  );

  const capture = useCallback(async () => {
    const at = ws.current;
    if (at === null) return;
    patch({ busy: "capture", notice: null });
    try {
      const r = await client.captureMode(at, CAPTURE_ID);
      if (ws.current !== at) return;
      if (r.status === "ok") {
        const draft: ModeDraft = { ...draftFromMode(r.mode, null), name: "" };
        const captured = { captured: r.captured, skipped: r.skipped };
        patch({ busy: null, editor: { draft, problems: [], captured } });
      } else {
        patch({ busy: null, notice: { kind: "error", message: r.message } });
      }
    } catch (err) {
      if (ws.current === at)
        patch({ busy: null, notice: { kind: "error", message: explain(err) } });
    }
  }, [client, patch, explain]);

  const change = useCallback(
    (draft: ModeDraft) =>
      setState((s) => (s.editor ? { ...s, editor: { ...s.editor, draft } } : s)),
    [],
  );

  const cancel = useCallback(() => patch({ editor: null }), [patch]);

  const save = useCallback(async () => {
    const at = ws.current;
    const { editor, modes } = current.current;
    if (at === null || editor === null) return;
    const problems = draftProblems(editor.draft, modes ?? []);
    if (problems.length > 0) {
      patch({ editor: { ...editor, problems } });
      return;
    }
    const taken = new Set((modes ?? []).map((m) => m.mode.id));
    const id = editor.draft.editing ?? uniqueId(slugify(editor.draft.name), taken);
    patch({ busy: "save", editor: { ...editor, problems: [] } });
    try {
      await client.saveMode(at, modeFromDraft(editor.draft, id), editor.draft.editing ?? undefined);
      if (ws.current !== at) return;
      patch({ busy: null, editor: null });
      await load(at);
    } catch (err) {
      if (ws.current !== at) return;
      const message = explain(err);
      setState((s) => ({
        ...s,
        busy: null,
        editor: s.editor ? { ...s.editor, problems: [message] } : null,
      }));
    }
  }, [client, patch, explain, load]);

  const remove = useCallback(
    async (id: string) => {
      const at = ws.current;
      if (at === null) return;
      patch({ busy: `delete:${id}` });
      try {
        await client.deleteMode(at, id);
        if (ws.current !== at) return;
        patch({ busy: null });
        await load(at);
      } catch (err) {
        if (ws.current === at)
          patch({ busy: null, notice: { kind: "error", message: explain(err) } });
      }
    },
    [client, patch, explain, load],
  );

  const dismiss = useCallback(() => patch({ notice: null }), [patch]);

  return {
    state,
    nameOf,
    activate,
    startNew,
    startEdit,
    startCopy,
    capture,
    change,
    cancel,
    save,
    remove,
    dismiss,
  };
}

// ---------------------------------------------------------------- pictures

/** A small screen with the zone filled in. */
export function ZonePreview(props: { zone: ZoneView }): ReactNode {
  const [l, t, r, b] = zoneFractions(props.zone);
  const pad = 3;
  const w = 42;
  const h = 26;
  return (
    <svg
      className="dk-zone"
      viewBox={`0 0 ${w + pad * 2} ${h + pad * 2}`}
      aria-hidden="true"
      focusable="false"
    >
      <rect
        className="dk-zone-screen"
        x="0.75"
        y="0.75"
        width={w + pad * 2 - 1.5}
        height={h + pad * 2 - 1.5}
        rx="4"
      />
      <rect
        className="dk-zone-area"
        x={pad + l * w + 0.75}
        y={pad + t * h + 0.75}
        width={Math.max((r - l) * w - 1.5, 1)}
        height={Math.max((b - t) * h - 1.5, 1)}
        rx="2"
      />
    </svg>
  );
}

/** The mode at a glance: each screen it uses with its zones. At most three screens. */
export function ModePreview(props: { mode: ModeView }): ReactNode {
  const screens = [...new Set(props.mode.layout.map((e) => e.monitor))].sort((a, b) => a - b);
  const shown = screens.slice(0, 3);
  const w = 48;
  const h = 30;
  const gap = 6;
  const width = shown.length * w + Math.max(shown.length - 1, 0) * gap;
  return (
    <svg
      className="dk-mode-preview"
      viewBox={`0 0 ${Math.max(width, w)} ${h}`}
      aria-hidden="true"
      focusable="false"
    >
      {shown.map((screen, i) => {
        const x0 = i * (w + gap);
        const zones = props.mode.layout.filter((e) => e.monitor === screen);
        return (
          <g key={screen}>
            <rect
              className="dk-zone-screen"
              x={x0 + 0.75}
              y="0.75"
              width={w - 1.5}
              height={h - 1.5}
              rx="4"
            />
            {zones.map((e, j) => {
              const [l, t, r, b] = zoneFractions(e.zone);
              const iw = w - 6;
              const ih = h - 6;
              return (
                <rect
                  // biome-ignore lint/suspicious/noArrayIndexKey: zones have no id and never reorder here.
                  key={j}
                  className="dk-zone-area"
                  x={x0 + 3 + l * iw + 0.75}
                  y={3 + t * ih + 0.75}
                  width={Math.max((r - l) * iw - 1.5, 1)}
                  height={Math.max((b - t) * ih - 1.5, 1)}
                  rx="2"
                />
              );
            })}
          </g>
        );
      })}
    </svg>
  );
}

// ---------------------------------------------------------------- list

function NoticeCard(props: {
  notice: ModeNotice;
  nameOf: (id: string) => string;
  onDismiss: () => void;
}): ReactNode {
  const n = props.notice;
  const status = noticeStatus(n);
  const tone = n.kind === "error" ? "danger" : activationTone(status);
  const icon: IconName = tone === "ok" ? "check" : tone === "neutral" ? "info" : "alert";
  return (
    <section
      className="dk-mode-result"
      data-tone={tone}
      role={n.kind === "error" ? "alert" : "status"}
      aria-label="Result"
    >
      <div className="dk-mode-result-head">
        <span className="dk-mode-result-icon">
          <Icon name={icon} />
        </span>
        <p className="dk-mode-result-title">{noticeText(n, props.nameOf)}</p>
        <button
          type="button"
          className="dk-btn dk-btn-ghost dk-btn-sm dk-btn-icon"
          aria-label="Dismiss"
          title="Dismiss"
          onClick={props.onDismiss}
        >
          <Icon name="close" />
        </button>
      </div>
      {n.kind === "result" && n.result.items.length > 0 ? (
        <ul className="dk-mode-result-items" aria-label="What opened">
          {n.result.items.map((item, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: one row per placement, in order.
            <li key={i} className="dk-mode-result-item" data-status={item.status}>
              <StatusDot
                tone={
                  item.status === "opened" ? "ok" : item.status === "failed" ? "danger" : "neutral"
                }
                label={itemStatusText(item.status)}
              />
              <span className="dk-mode-result-target">{item.target}</span>
              <span className="dk-mode-result-where">
                {`Screen ${item.monitor}, ${zoneText(item.zone).toLowerCase()}`}
              </span>
              {item.message && item.status !== "opened" ? (
                <span className="dk-mode-result-why">{item.message}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {n.kind === "result" && n.result.notes.length > 0 ? (
        <ul className="dk-mode-notes" aria-label="Notes">
          {n.result.notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/** The last result as a bar over any other view, so a palette or hotkey run is never silent. */
export function ModeBanner(props: {
  notice: ModeNotice;
  nameOf: (id: string) => string;
  onDetails: () => void;
  onDismiss: () => void;
}): ReactNode {
  const n = props.notice;
  const status = noticeStatus(n);
  const tone =
    n.kind === "error" || status === "failed" ? "danger" : status === "opened" ? undefined : "warn";
  return (
    <p className="dk-banner" data-tone={tone} role="status">
      <Icon name={tone === undefined ? "layout" : "alert"} />
      <span>{noticeText(n, props.nameOf)}</span>
      {n.kind === "error" ? null : (
        <button type="button" className="dk-btn dk-btn-sm" onClick={props.onDetails}>
          Details
        </button>
      )}
      <button
        type="button"
        className="dk-btn dk-btn-ghost dk-btn-sm dk-btn-icon"
        aria-label="Dismiss"
        title="Dismiss"
        onClick={props.onDismiss}
      >
        <Icon name="close" />
      </button>
    </p>
  );
}

function ModeRow(props: {
  entry: ModeEntryView;
  platform: string;
  views: readonly ViewChoice[];
  busy: string | null;
  onActivate: (id: string) => void;
  onEdit: (entry: ModeEntryView) => void;
  onCopy: (entry: ModeEntryView) => void;
  onDelete: (id: string) => void;
}): ReactNode {
  const { mode, source, hotkey } = props.entry;
  const [confirming, setConfirming] = useState(false);
  const name = modeName(mode);
  const titleId = `mode-${mode.id}-name`;
  const note = mode.hotkey ? hotkeyNote(hotkey) : null;
  const items = mode.layout.flatMap((e) => e.open.map(openFromEntry));
  const shown = items.slice(0, 4);
  const opening = props.busy === `open:${mode.id}`;
  const deleting = props.busy === `delete:${mode.id}`;
  return (
    <li className="dk-mode" data-mode-id={mode.id} aria-labelledby={titleId}>
      <div className="dk-mode-picture">
        <ModePreview mode={mode} />
      </div>
      <div className="dk-mode-text">
        <div className="dk-mode-title-row">
          <h2 className="dk-mode-name" id={titleId}>
            {name}
          </h2>
          {source === "config" ? (
            <span className="dk-tag" title="Change it in config.json, or make a copy">
              From config.json
            </span>
          ) : null}
        </div>
        <p className="dk-mode-summary">{modeSummary(mode)}</p>
        <ul className="dk-mode-items" aria-label="Opens">
          {shown.map((o, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: lines have no id and never reorder here.
            <li key={i} className="dk-mode-item" title={o.file ? `${o.value}: ${o.file}` : o.value}>
              <Icon name={kindInfo(o.kind).icon} />
              <span>{openLabel(o, props.views)}</span>
            </li>
          ))}
          {items.length > shown.length ? (
            <li className="dk-mode-item dk-mode-more">{`${items.length - shown.length} more`}</li>
          ) : null}
        </ul>
        {mode.hotkey ? (
          <p className="dk-mode-hotkey">
            <kbd className="dk-kbd">{comboLabel(mode.hotkey, props.platform)}</kbd>
            {note ? (
              <span className="dk-mode-hotkey-note" data-tone={note.tone}>
                {note.text}
              </span>
            ) : null}
          </p>
        ) : null}
      </div>
      <div className="dk-mode-actions">
        {confirming ? (
          <>
            <span className="dk-confirm-text">Delete this mode?</span>
            <button type="button" className="dk-btn dk-btn-sm" onClick={() => setConfirming(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="dk-btn dk-btn-sm dk-btn-danger-solid"
              onClick={() => {
                setConfirming(false);
                props.onDelete(mode.id);
              }}
            >
              Delete
            </button>
          </>
        ) : (
          <>
            {source === "saved" ? (
              <>
                <button
                  type="button"
                  className="dk-btn dk-btn-ghost dk-btn-sm dk-btn-icon"
                  aria-label={`Edit ${name}`}
                  title="Edit"
                  onClick={() => props.onEdit(props.entry)}
                >
                  <Icon name="edit" />
                </button>
                <button
                  type="button"
                  className="dk-btn dk-btn-ghost dk-btn-sm dk-btn-icon dk-btn-danger"
                  aria-label={`Delete ${name}`}
                  title="Delete"
                  disabled={deleting}
                  onClick={() => setConfirming(true)}
                >
                  <Icon name="trash" />
                </button>
              </>
            ) : (
              <button
                type="button"
                className="dk-btn dk-btn-ghost dk-btn-sm dk-btn-icon"
                aria-label={`Copy ${name}`}
                title="Make a copy you can edit"
                onClick={() => props.onCopy(props.entry)}
              >
                <Icon name="copy" />
              </button>
            )}
            <button
              type="button"
              className="dk-btn dk-btn-primary dk-btn-sm"
              aria-label={`Open ${name}`}
              disabled={opening}
              onClick={() => props.onActivate(mode.id)}
            >
              <Icon name="play" />
              <span>{opening ? "Opening…" : "Open"}</span>
            </button>
          </>
        )}
      </div>
    </li>
  );
}

export function ModesView(props: {
  modes: ModeEntryView[] | null;
  desk: DeskView | null;
  /** The DeskOS views a mode can open, with this workspace's names. */
  views: readonly ViewChoice[];
  error: string | null;
  notice: ModeNotice | null;
  busy: string | null;
  nameOf: (id: string) => string;
  onActivate: (id: string) => void;
  onNew: () => void;
  onCapture: () => void;
  onEdit: (entry: ModeEntryView) => void;
  onCopy: (entry: ModeEntryView) => void;
  onDelete: (id: string) => void;
  onDismiss: () => void;
}): ReactNode {
  const platform = props.desk?.platform ?? "";
  const caps = props.desk?.capabilities ?? {};
  const canPlace = caps.windowLayout === true && caps.monitors === true;
  const capturing = props.busy === "capture";
  const newButton = (
    <button type="button" className="dk-btn dk-btn-primary" onClick={props.onNew}>
      <Icon name="plus" />
      <span>New mode</span>
    </button>
  );
  return (
    <section className="dk-page" aria-labelledby="modes-title">
      <PageHeader
        id="modes-title"
        title="Modes"
        subtitle="Set up your desk for a task in one step: the apps, folders, and pages you need, each in its place."
        actions={
          <>
            <button
              type="button"
              className="dk-btn"
              disabled={capturing}
              onClick={props.onCapture}
              title="Make a mode from the windows open now"
            >
              <Icon name="layout" />
              <span>{capturing ? "Reading windows…" : "Save current layout"}</span>
            </button>
            {newButton}
          </>
        }
      />
      <div className="dk-mode-stack">
        {props.desk && !canPlace ? (
          <p className="dk-callout" role="note">
            <Icon name="info" />
            <span>
              DeskOS cannot open and place windows on this computer yet. You can make modes now;
              opening one shows what is not supported.
            </span>
          </p>
        ) : null}
        {props.notice ? (
          <NoticeCard notice={props.notice} nameOf={props.nameOf} onDismiss={props.onDismiss} />
        ) : null}
        {props.error ? (
          <p className="dk-callout" data-tone="danger" role="alert">
            <Icon name="alert" />
            <span>{props.error}</span>
          </p>
        ) : null}
        {props.modes === null ? (
          <p className="dk-loading">Loading…</p>
        ) : props.modes.length === 0 ? (
          <EmptyState icon="layout" title="No modes yet" action={newButton}>
            A mode opens what a task needs in one step: say your editor on the left, a terminal on
            the right, and the docs on a second screen. Give it a hotkey to switch from anywhere.
          </EmptyState>
        ) : (
          <ul className="dk-modes" aria-label="Your modes">
            {props.modes.map((entry) => (
              <ModeRow
                key={entry.mode.id}
                entry={entry}
                platform={platform}
                views={props.views}
                busy={props.busy}
                onActivate={props.onActivate}
                onEdit={props.onEdit}
                onCopy={props.onCopy}
                onDelete={props.onDelete}
              />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- editor

/**
 * Records a hotkey from the next key press. While it listens it keeps every
 * key from the shell (Ctrl+K, Ctrl+J, Escape) so the owner can pick any
 * combo. Tab still moves on, so the keyboard never gets stuck here.
 */
export function HotkeyRecorder(props: {
  id: string;
  labelId: string;
  value: string;
  platform: string;
  onChange: (combo: string) => void;
}): ReactNode {
  const [listening, setListening] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // A combo ending in Space clicks the button on key up; that click is not a new start.
  const swallowUp = useRef(false);
  const hintId = `${props.id}-hint`;

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (!listening) return;
    if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey) {
      setListening(false);
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const plain = !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
    if (plain && e.key === "Escape") {
      setListening(false);
      setProblem(null);
      return;
    }
    if (plain && (e.key === "Backspace" || e.key === "Delete")) {
      props.onChange("");
      setListening(false);
      setProblem(null);
      return;
    }
    const read = comboFromKey(e);
    if (read.status === "waiting") return;
    if (read.status === "invalid") {
      setProblem(read.message);
      return;
    }
    swallowUp.current = e.key === " ";
    props.onChange(read.combo);
    setProblem(null);
    setListening(false);
  };

  return (
    <div className="dk-hotkey">
      <div className="dk-hotkey-row">
        <button
          type="button"
          id={props.id}
          className="dk-hotkey-field"
          data-listening={listening ? "true" : undefined}
          data-empty={props.value ? undefined : "true"}
          aria-labelledby={`${props.labelId} ${props.id}`}
          aria-describedby={hintId}
          onClick={() => {
            setListening((l) => !l);
            setProblem(null);
          }}
          onKeyDown={onKeyDown}
          onKeyUp={(e) => {
            if (swallowUp.current) {
              swallowUp.current = false;
              e.preventDefault();
            }
          }}
          onBlur={() => setListening(false)}
        >
          {listening
            ? "Press the keys…"
            : props.value
              ? comboLabel(props.value, props.platform)
              : "None"}
        </button>
        {props.value && !listening ? (
          <button
            type="button"
            className="dk-btn dk-btn-ghost dk-btn-sm"
            onClick={() => props.onChange("")}
          >
            Remove
          </button>
        ) : null}
      </div>
      <p className="dk-hint" id={hintId}>
        {listening
          ? "Press the combination now. Escape cancels, Backspace removes the hotkey."
          : "Works in every app, so pick keys apps do not use, such as Ctrl+Alt+1."}
      </p>
      {problem ? (
        <p className="dk-inline-error" role="alert">
          {problem}
        </p>
      ) : null}
    </div>
  );
}

function OpenLine(props: {
  id: string;
  item: DraftOpen;
  views: readonly ViewChoice[];
  canRemove: boolean;
  onChange: (item: DraftOpen) => void;
  onRemove: () => void;
}): ReactNode {
  const { item } = props;
  const info = kindInfo(item.kind);
  const views = props.views.some((v) => v.id === item.value)
    ? props.views
    : [...props.views, { id: item.value, label: item.value }];
  return (
    <li className="dk-open-line">
      <span className="dk-open-icon">
        <Icon name={info.icon} />
      </span>
      <select
        id={`${props.id}-kind`}
        className="dk-input dk-input-sm dk-open-kind"
        aria-label="Kind"
        value={item.kind}
        onChange={(e) => {
          const kind = e.target.value as OpenKind;
          const value = kind === "deskos" ? "home" : item.kind === "deskos" ? "" : item.value;
          props.onChange({ kind, value, file: kind === "app" ? item.file : "" });
        }}
      >
        {OPEN_KINDS.map((k) => (
          <option key={k.id} value={k.id}>
            {k.label}
          </option>
        ))}
      </select>
      {item.kind === "deskos" ? (
        <select
          id={`${props.id}-value`}
          className="dk-input dk-input-sm dk-open-value"
          aria-label={info.field}
          value={item.value}
          onChange={(e) => props.onChange({ ...item, value: e.target.value })}
        >
          {views.map((v) => (
            <option key={v.id} value={v.id}>
              {v.label}
            </option>
          ))}
        </select>
      ) : (
        <input
          id={`${props.id}-value`}
          className="dk-input dk-input-sm dk-open-value"
          aria-label={info.field}
          type={item.kind === "url" ? "url" : "text"}
          value={item.value}
          placeholder={info.placeholder}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => props.onChange({ ...item, value: e.target.value })}
        />
      )}
      {item.kind === "app" ? (
        <input
          id={`${props.id}-file`}
          className="dk-input dk-input-sm dk-open-file"
          aria-label="File to open"
          value={item.file}
          placeholder="File to open (optional)"
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => props.onChange({ ...item, file: e.target.value })}
        />
      ) : null}
      {props.canRemove ? (
        <button
          type="button"
          className="dk-btn dk-btn-ghost dk-btn-sm dk-btn-icon"
          aria-label="Remove line"
          title="Remove"
          onClick={props.onRemove}
        >
          <Icon name="close" />
        </button>
      ) : null}
    </li>
  );
}

function PlaceEditor(props: {
  index: number;
  place: DraftPlace;
  screens: number;
  views: readonly ViewChoice[];
  canRemove: boolean;
  onChange: (place: DraftPlace) => void;
  onRemove: () => void;
}): ReactNode {
  const { place, index } = props;
  const base = `place-${index + 1}`;
  const label = `Place ${index + 1}`;
  const screenOptions = Array.from({ length: props.screens }, (_, i) => i + 1);
  const setItem = (j: number, item: DraftOpen) =>
    props.onChange({ ...place, items: place.items.map((x, k) => (k === j ? item : x)) });
  return (
    <li className="dk-place" aria-label={label}>
      <div className="dk-place-head">
        <ZonePreview zone={place.zone} />
        <span className="dk-place-title">{label}</span>
        <div className="dk-place-fields">
          <label className="dk-place-field">
            <span className="dk-label">Screen</span>
            <select
              id={`${base}-screen`}
              className="dk-input dk-input-sm"
              value={place.monitor}
              onChange={(e) => props.onChange({ ...place, monitor: Number(e.target.value) })}
            >
              {screenOptions.map((n) => (
                <option key={n} value={n}>
                  {n === 1 ? "1 (main)" : String(n)}
                </option>
              ))}
            </select>
          </label>
          <label className="dk-place-field">
            <span className="dk-label">Position</span>
            <select
              id={`${base}-zone`}
              className="dk-input dk-input-sm"
              value={typeof place.zone === "string" ? place.zone : "custom"}
              onChange={(e) => {
                if (e.target.value !== "custom") props.onChange({ ...place, zone: e.target.value });
              }}
            >
              {typeof place.zone === "string" ? null : <option value="custom">Custom area</option>}
              {ZONE_CHOICES.map((z) => (
                <option key={z.id} value={z.id}>
                  {z.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        {props.canRemove ? (
          <button
            type="button"
            className="dk-btn dk-btn-ghost dk-btn-sm dk-btn-icon"
            aria-label={`Remove place ${index + 1}`}
            title="Remove place"
            onClick={props.onRemove}
          >
            <Icon name="trash" />
          </button>
        ) : null}
      </div>
      <ul className="dk-open-lines" aria-label={`Opens in place ${index + 1}`}>
        {place.items.map((item, j) => (
          <OpenLine
            // biome-ignore lint/suspicious/noArrayIndexKey: lines are plain values the owner edits in place.
            key={j}
            id={`${base}-line-${j + 1}`}
            item={item}
            views={props.views}
            canRemove={place.items.length > 1}
            onChange={(next) => setItem(j, next)}
            onRemove={() =>
              props.onChange({ ...place, items: place.items.filter((_, k) => k !== j) })
            }
          />
        ))}
      </ul>
      {place.items.length < 20 ? (
        <button
          type="button"
          className="dk-link dk-place-add"
          aria-label={`Add another to place ${index + 1}`}
          onClick={() => props.onChange({ ...place, items: [...place.items, blankOpen()] })}
        >
          <Icon name="plus" />
          <span>Add another</span>
        </button>
      ) : null}
    </li>
  );
}

export function capturedText(c: { captured: number; skipped: number }): string {
  const first = `Read ${count(c.captured, "window")} from this desk. Check the list, then name the mode.`;
  return c.skipped > 0
    ? `${first} ${count(c.skipped, "window")} could not be read, so they are left out.`
    : first;
}

export function ModeEditor(props: {
  editor: ModeEditorState;
  desk: DeskView | null;
  busy: boolean;
  /** The DeskOS views a mode can open, with this workspace's names. */
  views: readonly ViewChoice[];
  onChange: (draft: ModeDraft) => void;
  onSave: () => void;
  onCancel: () => void;
}): ReactNode {
  const { draft, problems, captured } = props.editor;
  const platform = props.desk?.platform ?? "";
  const set = (p: Partial<ModeDraft>) => props.onChange({ ...draft, ...p });
  const screens = Math.max(4, ...draft.places.map((p) => p.monitor));
  const title =
    draft.editing !== null ? "Edit mode" : captured ? "New mode from this desk" : "New mode";
  return (
    <section className="dk-page dk-page-narrow" aria-labelledby="mode-editor-title">
      <div className="dk-back-row">
        <button
          type="button"
          className="dk-btn dk-btn-ghost dk-btn-sm dk-back"
          onClick={props.onCancel}
        >
          <Icon name="back" />
          <span>All modes</span>
        </button>
      </div>
      <PageHeader id="mode-editor-title" title={title} />
      <form
        className="dk-mode-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          props.onSave();
        }}
      >
        {captured ? (
          <p className="dk-callout" role="note">
            <Icon name="info" />
            <span>{capturedText(captured)}</span>
          </p>
        ) : null}
        <div className="dk-card dk-mode-basics">
          <div className="dk-field">
            <label className="dk-label" htmlFor="mode-name">
              Name
            </label>
            <input
              id="mode-name"
              className="dk-input"
              value={draft.name}
              maxLength={100}
              placeholder="Writing"
              autoComplete="off"
              onChange={(e) => set({ name: e.target.value })}
            />
          </div>
          <div className="dk-field">
            <span className="dk-label" id="mode-hotkey-label">
              Hotkey
            </span>
            <HotkeyRecorder
              id="mode-hotkey"
              labelId="mode-hotkey-label"
              value={draft.hotkey}
              platform={platform}
              onChange={(hotkey) => set({ hotkey })}
            />
          </div>
        </div>

        <section className="dk-section" aria-labelledby="mode-places-title">
          <div className="dk-section-head">
            <h2 className="dk-section-title" id="mode-places-title">
              What opens where
            </h2>
          </div>
          <p className="dk-hint">
            Screen 1 is your main screen. When this computer has fewer screens than the mode uses,
            the extra screens become virtual desktops.
          </p>
          <ol className="dk-places">
            {draft.places.map((place, i) => (
              <PlaceEditor
                // biome-ignore lint/suspicious/noArrayIndexKey: places are plain values the owner edits in place.
                key={i}
                index={i}
                place={place}
                screens={screens}
                views={props.views}
                canRemove={draft.places.length > 1}
                onChange={(next) =>
                  set({ places: draft.places.map((x, j) => (j === i ? next : x)) })
                }
                onRemove={() => set({ places: draft.places.filter((_, j) => j !== i) })}
              />
            ))}
          </ol>
          {draft.places.length < 50 ? (
            <div>
              <button
                type="button"
                className="dk-btn dk-btn-sm"
                onClick={() => set({ places: [...draft.places, nextPlace(draft.places)] })}
              >
                <Icon name="plus" />
                <span>Add a place</span>
              </button>
            </div>
          ) : null}
        </section>

        {problems.length > 0 ? (
          <div className="dk-callout" data-tone="danger" role="alert">
            <Icon name="alert" />
            <ul className="dk-problems">
              {problems.map((p) => (
                <li key={p} className="dk-prewrap">
                  {p}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <div className="dk-form-foot">
          <button type="button" className="dk-btn" onClick={props.onCancel}>
            Cancel
          </button>
          <button type="submit" className="dk-btn dk-btn-primary" disabled={props.busy}>
            {props.busy ? "Saving…" : "Save mode"}
          </button>
        </div>
      </form>
    </section>
  );
}
