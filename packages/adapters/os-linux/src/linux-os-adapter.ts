import os from "node:os";
import {
  type Clock,
  type Disposable,
  failed,
  type Monitor,
  notificationSchema,
  type OpenTarget,
  type OsAdapter,
  type OsCapabilities,
  type OsNotification,
  type OsResult,
  ok,
  type Placement,
  type PlacementReport,
  type ResolvedMode,
  resolvedModeSchema,
  runProcess,
  systemClock,
  unsupported,
  type WindowInfo,
  type WindowRef,
} from "@deskos/core";
import { codeOf, firstLine, HelperSession, messageOf, type SpawnHelper } from "@deskos/os-helper";
import { z } from "zod";
import {
  fillsWorkArea,
  isAppWindow,
  isShownAppWindow,
  matchesExpect,
  near,
  pickExisting,
  pickLaunched,
  pickRunning,
  pixels,
  placementKey,
  type Remembered,
  toWindowInfo,
} from "./desk.ts";
import {
  type DesktopEntry,
  defaultEntry,
  findEntry,
  mimeappsFiles,
  parseDesktopEntry,
} from "./desktop-entries.ts";
import { LINUX_HOTKEYS } from "./keys.ts";
import {
  appQuery,
  type FoundApp,
  type LaunchPlan,
  type PlanResult,
  planApp,
  planFolder,
  planTerminal,
  planUrl,
  type Terminal,
  terminalOrder,
} from "./launch.ts";
import {
  type RawMonitor,
  type RawRect,
  type RawWindow,
  rawMonitorSchema,
  type WindowList,
  windowListSchema,
} from "./protocol.ts";
import { linuxStartFailure, spawnPythonHelper } from "./python.ts";
import { entryDirs, type LinuxSystem, launchEnv, realSystem, which } from "./system.ts";

/**
 * The OsAdapter for Linux (M3-T04, best effort). On X11 a python3 helper
 * (helper.py, Xlib through ctypes) lists screens and windows, places them,
 * moves them between virtual desktops, and holds hotkeys; this class
 * decides, and starts apps itself from their desktop entries. Wayland lets
 * no app place other apps' windows, so there it answers "not supported".
 * Design: DECISIONS.md "Linux adapter (M3-T04)".
 */

export type LinuxSession = "x11" | "wayland" | "none";

/** What kind of graphical session the daemon runs in, from its environment. */
export function sessionOf(env: Readonly<Record<string, string | undefined>>): LinuxSession {
  if (env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === "wayland") return "wayland";
  if (env.DISPLAY) return "x11";
  return "none";
}

const X11: OsCapabilities = {
  hotkeys: true,
  windowLayout: true,
  virtualDesktops: true,
  monitors: true,
  notifications: true,
  focusWindow: true,
  windowList: true,
};

export interface LinuxTiming {
  launchMs: number;
  runningMs: number;
  pollMs: number;
  settleMs: number;
  readyMs: number;
  requestMs: number;
  displaysDebounceMs: number;
}

export const DEFAULT_TIMING: LinuxTiming = {
  launchMs: 20_000,
  runningMs: 5_000,
  pollMs: 250,
  settleMs: 700,
  readyMs: 20_000,
  requestMs: 10_000,
  displaysDebounceMs: 500,
};

export type Notifier = (title: string, body: string) => Promise<void>;

export interface LinuxOsAdapterOptions {
  configDir: string;
  home?: string;
  /** Decides the session (DISPLAY, WAYLAND_DISPLAY) and what apps start with. Default: the daemon's. */
  env?: Readonly<Record<string, string | undefined>>;
  clock?: Clock;
  spawnHelper?: SpawnHelper;
  system?: LinuxSystem;
  timing?: Partial<LinuxTiming>;
  notifier?: Notifier;
  onError?: (err: unknown) => void;
}

/** Desktop entries are read again when an app is not found and the last read is this old. */
const RESCAN_MS = 30_000;

const placedSchema = z.null();

function toMonitor(m: RawMonitor, primary: boolean): Monitor {
  return {
    id: m.id,
    primary,
    bounds: { ...m.bounds },
    workArea: { ...m.workArea },
    scale: m.scale,
  };
}

export class LinuxOsAdapter implements OsAdapter {
  readonly platform = "linux" as const;
  readonly #configDir: string;
  readonly #home: string;
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #kind: LinuxSession;
  readonly #timing: LinuxTiming;
  readonly #clock: Clock;
  readonly #system: LinuxSystem;
  readonly #notify: Notifier;
  readonly #session: HelperSession;
  readonly #remembered = new Map<string, Remembered>();
  #entries: DesktopEntry[] | null = null;
  #scannedAt = 0;

  constructor(opts: LinuxOsAdapterOptions) {
    this.#configDir = opts.configDir;
    this.#home = opts.home ?? os.homedir();
    this.#env = opts.env ?? process.env;
    this.#kind = sessionOf(this.#env);
    this.#clock = opts.clock ?? systemClock;
    this.#timing = { ...DEFAULT_TIMING, ...opts.timing };
    this.#system = opts.system ?? realSystem;
    const env = this.#env;
    const system = this.#system;
    this.#notify = opts.notifier ?? ((title, body) => notifySend(system, env, title, body));
    const spawnHelper =
      opts.spawnHelper ??
      (() => spawnPythonHelper(which(system, "python3", env) ?? "python3", launchEnv(env)));
    this.#session = new HelperSession({
      name: "Linux helper",
      spawn: spawnHelper,
      clock: this.#clock,
      timing: this.#timing,
      hotkeys: LINUX_HOTKEYS,
      monitors: () => this.listMonitors(),
      onError: opts.onError ?? (() => {}),
      startFailure: linuxStartFailure,
    });
  }

  /** The session kind this adapter decided on. */
  get session(): LinuxSession {
    return this.#kind;
  }

  capabilities(): OsCapabilities {
    if (this.#kind === "x11") return { ...X11 };
    return {
      hotkeys: false,
      windowLayout: false,
      virtualDesktops: false,
      // Wayland desktops run XWayland, which knows the screens.
      monitors: this.#hasX(),
      notifications: this.#kind === "wayland",
      focusWindow: false,
      windowList: false,
    };
  }

  configDir(): string {
    return this.#configDir;
  }

  async registerHotkey(combo: string, callback: () => void): Promise<OsResult<Disposable>> {
    if (this.#kind !== "x11") return unsupported(this.#where("global hotkeys"), this.platform);
    return this.#session.registerHotkey(combo, callback);
  }

  openMode(mode: ResolvedMode): Promise<OsResult<PlacementReport[]>> {
    if (this.#kind !== "x11") {
      return Promise.resolve(unsupported(this.#where("arranging windows"), this.platform));
    }
    return this.#session.serialize(() => this.#openMode(mode));
  }

  async focusWindow(ref: WindowRef): Promise<OsResult> {
    if (this.#kind !== "x11") return unsupported(this.#where("focusing windows"), this.platform);
    if (!/^[1-9]\d{0,15}$/.test(ref.id)) return failed("No such window.");
    try {
      const r = await this.#session.call(
        "focus",
        { window: Number(ref.id) },
        z.object({ focused: z.boolean() }),
      );
      return r.focused ? ok() : failed("The window manager kept another window in front.");
    } catch (err) {
      return failed(codeOf(err) === "gone" ? "That window is closed." : messageOf(err));
    }
  }

  async listMonitors(): Promise<OsResult<Monitor[]>> {
    if (!this.#hasX()) return unsupported(this.#where("listing monitors"), this.platform);
    try {
      const raw = await this.#monitors();
      if (raw.length === 0) return failed("No monitor was found.");
      // At most one primary; without one, the one at the origin (else the first) is.
      const primary =
        raw.find((m) => m.primary) ??
        raw.find((m) => m.bounds.x === 0 && m.bounds.y === 0) ??
        raw[0];
      return ok(raw.map((m) => toMonitor(m, m === primary)));
    } catch (err) {
      return failed(messageOf(err));
    }
  }

  async listWindows(): Promise<OsResult<WindowInfo[]>> {
    if (this.#kind !== "x11") return unsupported(this.#where("listing windows"), this.platform);
    try {
      const list = await this.#windows();
      const monitors = await this.#monitors();
      const entries = this.#loadEntries(false);
      const out: WindowInfo[] = [];
      for (const w of list.windows) {
        if (!isShownAppWindow(w, list.desktop)) continue;
        const info = toWindowInfo(w, monitors, entries);
        if (info) out.push(info);
      }
      return ok(out);
    } catch (err) {
      return failed(messageOf(err));
    }
  }

  onMonitorsChanged(callback: (monitors: Monitor[]) => void): Disposable {
    if (!this.#hasX()) return { dispose: () => {} };
    return this.#session.onMonitorsChanged(callback);
  }

  async notify(notification: OsNotification): Promise<OsResult> {
    if (this.#kind === "none") {
      return unsupported(this.#where("notifications"), this.platform);
    }
    const parsed = notificationSchema.safeParse(notification);
    if (!parsed.success) return failed("A notification needs a title of 1 to 200 characters.");
    try {
      await this.#notify(parsed.data.title, parsed.data.body ?? "");
      return ok();
    } catch (err) {
      return failed(messageOf(err));
    }
  }

  async close(): Promise<void> {
    this.#session.close();
  }

  // ---- The session -----------------------------------------------------

  #hasX(): boolean {
    return this.#kind === "x11" || (this.#kind === "wayland" && Boolean(this.#env.DISPLAY));
  }

  #where(what: string): string {
    return this.#kind === "wayland" ? `${what} on Wayland` : `${what} without a graphical session`;
  }

  #monitors(): Promise<RawMonitor[]> {
    return this.#session.call("monitors", {}, z.array(rawMonitorSchema));
  }

  #windows(): Promise<WindowList> {
    return this.#session.call("windows", {}, windowListSchema);
  }

  #loadEntries(refresh: boolean): DesktopEntry[] {
    const stale = this.#clock.now() - this.#scannedAt > RESCAN_MS;
    if (this.#entries === null || (refresh && stale)) {
      this.#entries = this.#system.scanEntries(entryDirs(this.#env, this.#home));
      this.#scannedAt = this.#clock.now();
    }
    return this.#entries;
  }

  #which(command: string): string | null {
    return which(this.#system, command, this.#env);
  }

  #defaultFor(...mimes: string[]): DesktopEntry | null {
    const entries = this.#loadEntries(false);
    const texts = mimeappsFiles(this.#env, this.#home).map((f) => this.#system.readText(f));
    for (const mime of mimes) {
      const entry = defaultEntry(mime, entries, texts);
      if (entry) return entry;
    }
    return null;
  }

  #terminal(): Terminal | null {
    const system = this.#which("x-terminal-emulator");
    const resolved = system ? (this.#system.realpath(system) ?? system) : null;
    for (const kind of terminalOrder(this.#env, resolved)) {
      const command = this.#which(kind.name);
      if (command) return { kind, command };
    }
    return null;
  }

  #findApp(query: string): FoundApp | null {
    if (query.startsWith("/")) {
      if (query.endsWith(".desktop")) {
        const text = this.#system.readText(query);
        const id =
          query
            .split("/")
            .at(-1)
            ?.replace(/\.desktop$/, "") ?? "";
        const entry = text === null ? null : parseDesktopEntry(id, query, text);
        return entry ? { entry } : null;
      }
      return this.#system.isExecutable(query) ? { command: query } : null;
    }
    const entry =
      findEntry(this.#loadEntries(false), query) ?? findEntry(this.#loadEntries(true), query);
    if (entry) return { entry };
    const command = this.#which(query);
    return command ? { command } : null;
  }

  // ---- Modes -----------------------------------------------------------

  async #openMode(input: ResolvedMode): Promise<OsResult<PlacementReport[]>> {
    const parsed = resolvedModeSchema.safeParse(input);
    if (!parsed.success) return failed("That mode is not valid.");
    const mode = parsed.data;
    if (mode.placements.length === 0) return ok([]);
    let monitors: RawMonitor[];
    let start: WindowList;
    try {
      monitors = await this.#monitors();
      start = await this.#windows();
    } catch (err) {
      return failed(messageOf(err));
    }
    const claimed = new Set<number>();
    const reports: PlacementReport[] = [];
    for (const [index, placement] of mode.placements.entries()) {
      let result: OsResult;
      try {
        result = await this.#openOne(mode.id, index, placement, monitors, claimed, start);
      } catch (err) {
        result = failed(messageOf(err));
      }
      reports.push({ index, result });
    }
    return ok(reports);
  }

  async #openOne(
    modeId: string,
    index: number,
    placement: Placement,
    monitors: readonly RawMonitor[],
    claimed: Set<number>,
    start: WindowList,
  ): Promise<OsResult> {
    const monitor = monitors.find((m) => m.id === placement.monitorId);
    if (!monitor) return failed(`Monitor ${placement.monitorId} is not connected.`);
    const extra = placement.desktop ?? 0;
    if (extra > 0 && !start.managed) {
      return unsupported("virtual desktops without a window manager", this.platform);
    }
    // Desktops count from the one the owner is on.
    const desktop = start.desktop + extra;
    const planned = this.#plan(placement.open);
    if (!planned.ok) return planned;
    const plan = planned.value;
    const key = placementKey(modeId, index, placement.open);
    const list = await this.#windows();
    let target = pickExisting(
      list.windows,
      claimed,
      placement.open,
      plan.expect,
      this.#remembered.get(key),
    );
    const fresh = target === null;
    if (target === null) {
      const launched = await this.#launch(plan, list, claimed);
      if (!launched.ok) return launched;
      target = launched.value;
    }
    claimed.add(target.id);
    this.#remembered.set(key, { id: target.id, pid: target.pid });
    const rect = pixels(placement.rect);
    const maximize = fillsWorkArea(rect, monitor.workArea);
    return this.#place(target, rect, maximize, start.managed ? desktop : undefined, fresh);
  }

  #plan(open: OpenTarget): OsResult<LaunchPlan> {
    let r: PlanResult;
    switch (open.kind) {
      case "folder":
        r = planFolder(
          open.path,
          this.#home,
          this.#defaultFor("inode/directory"),
          this.#which("xdg-open"),
        );
        break;
      case "terminal":
        r = planTerminal(open.cwd, this.#home, this.#terminal());
        break;
      case "url":
        r = planUrl(
          open.url,
          this.#defaultFor("x-scheme-handler/https", "x-scheme-handler/http", "text/html"),
          this.#which("xdg-open"),
        );
        break;
      case "app": {
        const query = appQuery(open.app, this.#home);
        r = planApp(open.app, open.path, this.#home, query ? this.#findApp(query) : null);
        break;
      }
      case "deskos":
        return unsupported("opening DeskOS views from a mode", this.platform);
    }
    return r.ok ? ok(r.plan) : failed(r.message);
  }

  async #launch(
    plan: LaunchPlan,
    before: WindowList,
    claimed: ReadonlySet<number>,
  ): Promise<OsResult<RawWindow>> {
    const seen = new Set(before.windows.map((w) => w.id));
    const running = before.windows.some((w) => isAppWindow(w) && matchesExpect(w, plan.expect));
    let pid: number;
    try {
      pid = await this.#system.start(plan.launch, launchEnv(this.#env));
    } catch (err) {
      return failed(`Could not start ${plan.launch.command}: ${messageOf(err)}`);
    }
    const waitMs = running ? this.#timing.runningMs : this.#timing.launchMs;
    const deadline = this.#clock.now() + waitMs;
    let list = before;
    while (this.#clock.now() < deadline) {
      await this.#session.sleep(this.#timing.pollMs);
      list = await this.#windows();
      const found = pickLaunched(list.windows, seen, claimed, plan.expect, pid, list.desktop);
      if (found) return ok(found);
    }
    const taken = pickRunning(list.windows, claimed, plan.expect, list.desktop);
    if (taken) return ok(taken);
    return failed(
      `It started, but no window appeared within ${Math.round(waitMs / 1000)} seconds to place.`,
    );
  }

  /**
   * Places the window and brings it forward. A new one is checked again
   * shortly after: apps that size themselves on start undo the first move.
   */
  async #place(
    w: RawWindow,
    rect: RawRect,
    maximize: boolean,
    desktop: number | undefined,
    fresh: boolean,
  ): Promise<OsResult> {
    const args = {
      window: w.id,
      rect,
      maximize,
      raise: true,
      ...(desktop === undefined ? {} : { desktop }),
    };
    try {
      await this.#session.call("place", args, placedSchema);
      if (!fresh || maximize) return ok();
      for (let check = 0; check < 2; check++) {
        await this.#session.sleep(this.#timing.settleMs);
        const now = (await this.#windows()).windows.find((x) => x.id === w.id);
        if (!now) return failed("The window closed right after it opened.");
        if (near(now.rect, rect)) return ok();
        await this.#session.call("place", args, placedSchema);
      }
      // As close as the app allows (some have a minimum size).
      return ok();
    } catch (err) {
      switch (codeOf(err)) {
        case "gone":
          return failed("The window closed before it could be placed.");
        case "desktops":
          return failed(`Desktop ${(desktop ?? 0) + 1} does not exist: ${messageOf(err)}`);
        default:
          return failed(messageOf(err));
      }
    }
  }
}

/** Shows a notification with notify-send (libnotify), which most desktops have. */
async function notifySend(
  system: LinuxSystem,
  env: Readonly<Record<string, string | undefined>>,
  title: string,
  body: string,
): Promise<void> {
  const command = which(system, "notify-send", env);
  if (command === null) {
    throw new Error(
      "notify-send is not installed (the libnotify package), so DeskOS cannot show notifications.",
    );
  }
  const r = await runProcess(command, ["--app-name=DeskOS", "--", title, ...(body ? [body] : [])], {
    timeoutMs: 15_000,
  });
  if (r.code !== 0)
    throw new Error(firstLine(r.stderr) || "The desktop did not show the notification.");
}
