import { createHash } from "node:crypto";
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
  systemClock,
  unsupported,
  type WindowInfo,
  type WindowRef,
} from "@deskos/core";
import {
  codeOf,
  HelperSession,
  type HotkeyCodec,
  messageOf,
  nativeOf,
  type SpawnHelper,
} from "@deskos/os-helper";
import { z } from "zod";
import {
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
import { hotkeyCode } from "./keys.ts";
import {
  joinArgs,
  type LaunchPlan,
  type PlanResult,
  planApp,
  planFolder,
  planTerminal,
  planUrl,
} from "./launch.ts";
import { spawnPowerShellHelper, windowsStartFailure } from "./powershell.ts";
import {
  type DefaultBrowser,
  defaultBrowserSchema,
  type RawApp,
  type RawMonitor,
  type RawRect,
  type RawWindow,
  rawAppSchema,
  rawMonitorSchema,
  rawWindowSchema,
} from "./protocol.ts";

/**
 * The OsAdapter for Windows 10 and 11 (M3-T03). Win32 calls run in one
 * long-lived Windows PowerShell 5.1 helper (helper.ps1 compiling
 * helper.cs), which ships with Windows, so nothing is installed. This class
 * decides; the helper only does. Design: DECISIONS.md "Windows adapter".
 */

const CAPABILITIES: OsCapabilities = {
  hotkeys: true,
  windowLayout: true,
  // The documented API cannot make or switch desktops: extra layout screens share real ones.
  virtualDesktops: false,
  monitors: true,
  notifications: true,
  focusWindow: true,
  windowList: true,
};

export interface WindowsTiming {
  /** Longest wait for a new app's first window. */
  launchMs: number;
  /** The wait when the app already had a window (it may take the request in that one). */
  runningMs: number;
  /** How often to look for the new window. */
  pollMs: number;
  /** After placing a new window: apps that resize themselves on start do it by then. */
  settleMs: number;
  /** Helper start, C# compile included. */
  readyMs: number;
  requestMs: number;
  /** Starting an app can wait on a UAC prompt; reading the Start menu takes seconds. */
  slowRequestMs: number;
  /** Display changes come in bursts. */
  displaysDebounceMs: number;
  /** How long the Start menu list is reused. */
  appsTtlMs: number;
}

export const DEFAULT_TIMING: WindowsTiming = {
  launchMs: 20_000,
  runningMs: 5_000,
  pollMs: 250,
  settleMs: 700,
  readyMs: 45_000,
  requestMs: 15_000,
  slowRequestMs: 60_000,
  displaysDebounceMs: 500,
  appsTtlMs: 5 * 60_000,
};

export interface WindowsOsAdapterOptions {
  configDir: string;
  /** For `~` in paths. Default: the user's home. */
  home?: string;
  clock?: Clock;
  /** Tests script the helper; default is the real one. */
  spawnHelper?: SpawnHelper;
  timing?: Partial<WindowsTiming>;
  /** Trouble with no caller to tell: a helper that stopped, a hotkey lost on restart. */
  onError?: (err: unknown) => void;
}

const placedSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});

function toMonitor(m: RawMonitor): Monitor {
  return {
    id: m.id,
    primary: m.primary,
    bounds: { ...m.bounds },
    workArea: { ...m.workArea },
    scale: m.dpi / 96,
  };
}

/** A combo as Windows names its keys: the Windows key, not Meta. */
export function windowsLabel(combo: string): string {
  return combo.replace(/\bMeta\b/, "Win");
}

const WINDOWS_HOTKEYS: HotkeyCodec = {
  args: (hotkey) => hotkeyCode(hotkey),
  label: windowsLabel,
  failure: (err, label) =>
    codeOf(err) === "taken"
      ? `${label} is already used by Windows or another app.`
      : `Could not register ${label}: ${messageOf(err)}`,
};

/** Windows keeps toast tags short; the same tag still replaces the same toast. */
export function toastTag(tag: string): string {
  return createHash("sha256").update(tag).digest("hex").slice(0, 16);
}

function launchFailure(plan: LaunchPlan, err: unknown): string {
  switch (nativeOf(err)) {
    case 2:
    case 3:
      return `Could not start ${plan.file}: it was not found.`;
    case 1223:
      return `Starting ${plan.file} was cancelled.`;
    default:
      return `Could not start ${plan.file}: ${messageOf(err)}`;
  }
}

function placeFailure(err: unknown): string {
  if (nativeOf(err) === 5) {
    return "Windows did not let DeskOS move this window. It may be running as administrator.";
  }
  if (codeOf(err) === "gone") return "The window closed before it could be placed.";
  return messageOf(err);
}

export class WindowsOsAdapter implements OsAdapter {
  readonly platform = "windows" as const;
  readonly #configDir: string;
  readonly #home: string;
  readonly #clock: Clock;
  readonly #timing: WindowsTiming;
  readonly #onError: (err: unknown) => void;
  readonly #session: HelperSession;
  #apps: { readonly list: RawApp[]; readonly at: number } | null = null;
  /** The window each placement put in place last time, for running a mode again (F2 AC4). */
  readonly #remembered = new Map<string, Remembered>();

  constructor(opts: WindowsOsAdapterOptions) {
    this.#configDir = opts.configDir;
    this.#home = opts.home ?? os.homedir();
    this.#clock = opts.clock ?? systemClock;
    this.#timing = { ...DEFAULT_TIMING, ...opts.timing };
    this.#onError = opts.onError ?? (() => {});
    this.#session = new HelperSession({
      name: "Windows helper",
      spawn: opts.spawnHelper ?? spawnPowerShellHelper,
      clock: this.#clock,
      timing: this.#timing,
      hotkeys: WINDOWS_HOTKEYS,
      monitors: () => this.listMonitors(),
      onError: this.#onError,
      startFailure: windowsStartFailure,
    });
  }

  capabilities(): OsCapabilities {
    return { ...CAPABILITIES };
  }

  configDir(): string {
    return this.#configDir;
  }

  registerHotkey(combo: string, callback: () => void): Promise<OsResult<Disposable>> {
    return this.#session.registerHotkey(combo, callback);
  }

  openMode(mode: ResolvedMode): Promise<OsResult<PlacementReport[]>> {
    return this.#session.serialize(() => this.#openMode(mode));
  }

  async focusWindow(ref: WindowRef): Promise<OsResult> {
    if (!/^[1-9]\d{0,15}$/.test(ref.id)) return failed("No such window.");
    try {
      const r = await this.#call(
        "focus",
        { hwnd: Number(ref.id) },
        z.object({ focused: z.boolean() }),
      );
      return r.focused ? ok() : failed("Windows kept another window in front.");
    } catch (err) {
      return failed(codeOf(err) === "gone" ? "That window is closed." : messageOf(err));
    }
  }

  async listMonitors(): Promise<OsResult<Monitor[]>> {
    try {
      const raw = await this.#monitors();
      if (raw.length === 0) return failed("No monitor was found.");
      return ok(raw.map(toMonitor));
    } catch (err) {
      return failed(messageOf(err));
    }
  }

  async listWindows(): Promise<OsResult<WindowInfo[]>> {
    try {
      const raw = await this.#windows(true);
      const apps = await this.#appList();
      const list: WindowInfo[] = [];
      for (const w of raw) {
        if (!isShownAppWindow(w)) continue;
        const info = toWindowInfo(w, apps);
        if (info) list.push(info);
      }
      return ok(list);
    } catch (err) {
      return failed(messageOf(err));
    }
  }

  onMonitorsChanged(callback: (monitors: Monitor[]) => void): Disposable {
    return this.#session.onMonitorsChanged(callback);
  }

  async notify(notification: OsNotification): Promise<OsResult> {
    const parsed = notificationSchema.safeParse(notification);
    if (!parsed.success) return failed("A notification needs a title of 1 to 200 characters.");
    const { title, body, tag } = parsed.data;
    try {
      await this.#call(
        "notify",
        {
          title,
          ...(body === undefined ? {} : { body }),
          ...(tag === undefined ? {} : { tag: toastTag(tag) }),
        },
        z.null(),
      );
      return ok();
    } catch (err) {
      return failed(messageOf(err));
    }
  }

  /** Stops the helper; hotkeys go with it. The adapter is done after this. */
  async close(): Promise<void> {
    this.#session.close();
  }

  // ---- The helper ------------------------------------------------------

  #call<T>(
    op: string,
    args: Readonly<Record<string, unknown>>,
    schema: z.ZodType<T>,
    timeoutMs = this.#timing.requestMs,
  ): Promise<T> {
    return this.#session.call(op, args, schema, timeoutMs);
  }

  #monitors(): Promise<RawMonitor[]> {
    return this.#call("monitors", {}, z.array(rawMonitorSchema));
  }

  /** Folders cost a call into File Explorer: only when a folder matters. */
  #windows(folders: boolean): Promise<RawWindow[]> {
    return this.#call("windows", { folders }, z.array(rawWindowSchema));
  }

  async #appList(): Promise<RawApp[]> {
    const now = this.#clock.now();
    if (this.#apps && now - this.#apps.at < this.#timing.appsTtlMs) return this.#apps.list;
    try {
      const list = await this.#call("apps", {}, z.array(rawAppSchema), this.#timing.slowRequestMs);
      this.#apps = { list, at: now };
      return list;
    } catch (err) {
      this.#onError(err);
      return this.#apps?.list ?? [];
    }
  }

  async #findExe(name: string): Promise<string | null> {
    try {
      return await this.#call("findExe", { name }, z.string().nullable());
    } catch {
      return null;
    }
  }

  async #browser(): Promise<DefaultBrowser | null> {
    try {
      return await this.#call("defaultBrowser", {}, defaultBrowserSchema);
    } catch {
      return null;
    }
  }

  #sleep(ms: number): Promise<void> {
    return this.#session.sleep(ms);
  }

  // ---- Modes -----------------------------------------------------------

  async #openMode(input: ResolvedMode): Promise<OsResult<PlacementReport[]>> {
    const parsed = resolvedModeSchema.safeParse(input);
    if (!parsed.success) return failed("That mode is not valid.");
    const mode = parsed.data;
    if (mode.placements.length === 0) return ok([]);
    let monitors: RawMonitor[];
    try {
      monitors = await this.#monitors();
    } catch (err) {
      return failed(messageOf(err));
    }
    const claimed = new Set<number>();
    const reports: PlacementReport[] = [];
    for (const [index, placement] of mode.placements.entries()) {
      let result: OsResult;
      try {
        result = await this.#openOne(mode.id, index, placement, monitors, claimed);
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
  ): Promise<OsResult> {
    if (placement.desktop !== undefined && placement.desktop > 0) {
      return unsupported("virtual desktops", this.platform);
    }
    const monitor = monitors.find((m) => m.id === placement.monitorId);
    if (!monitor) return failed(`Monitor ${placement.monitorId} is not connected.`);
    const planned = await this.#plan(placement.open);
    if (!planned.ok) return planned;
    const plan = planned.value;
    const folders = placement.open.kind === "folder";
    const key = placementKey(modeId, index, placement.open);
    const windows = await this.#windows(folders);
    let target = pickExisting(
      windows,
      claimed,
      placement.open,
      plan.expect,
      this.#remembered.get(key),
    );
    const fresh = target === null;
    if (target === null) {
      const launched = await this.#launch(plan, windows, claimed, folders);
      if (!launched.ok) return launched;
      target = launched.value;
    }
    claimed.add(target.hwnd);
    this.#remembered.set(key, { hwnd: target.hwnd, pid: target.pid });
    const rect = pixels(placement.rect);
    return this.#place(target.hwnd, rect, near(rect, monitor.workArea), fresh);
  }

  async #plan(open: OpenTarget): Promise<OsResult<LaunchPlan>> {
    let r: PlanResult | null;
    switch (open.kind) {
      case "folder":
        r = planFolder(open.path, this.#home);
        break;
      case "url":
        r = planUrl(open.url, await this.#browser());
        break;
      case "terminal":
        r = planTerminal(open.cwd, this.#home, await this.#findExe("wt"));
        break;
      case "app": {
        const apps = await this.#appList();
        r =
          planApp(open.app, open.path, this.#home, apps) ??
          planApp(open.app, open.path, this.#home, apps, await this.#findExe(open.app));
        break;
      }
      case "deskos":
        return unsupported("opening DeskOS views from a mode", this.platform);
    }
    if (r === null) return failed(`${open.kind} could not be planned`);
    return r.ok ? ok(r.plan) : failed(r.message);
  }

  async #launch(
    plan: LaunchPlan,
    before: readonly RawWindow[],
    claimed: ReadonlySet<number>,
    folders: boolean,
  ): Promise<OsResult<RawWindow>> {
    const seen = new Set(before.map((w) => w.hwnd));
    const running = before.some((w) => isAppWindow(w) && matchesExpect(w, plan.expect));
    let pid = 0;
    try {
      const started = await this.#call(
        "launch",
        {
          file: plan.file,
          params: joinArgs(plan.args),
          ...(plan.cwd === undefined ? {} : { cwd: plan.cwd }),
        },
        z.object({ pid: z.number() }),
        this.#timing.slowRequestMs,
      );
      pid = started.pid;
    } catch (err) {
      return failed(launchFailure(plan, err));
    }
    const waitMs = running ? this.#timing.runningMs : this.#timing.launchMs;
    const deadline = this.#clock.now() + waitMs;
    let windows = before;
    while (this.#clock.now() < deadline) {
      await this.#sleep(this.#timing.pollMs);
      windows = await this.#windows(folders);
      const found = pickLaunched(windows, seen, claimed, plan.expect, pid);
      if (found) return ok(found);
    }
    const taken = pickRunning(windows, claimed, plan.expect);
    if (taken) return ok(taken);
    return failed(
      `It started, but no window appeared within ${Math.round(waitMs / 1000)} seconds to place.`,
    );
  }

  /**
   * Places the window. A new one is checked again shortly after: apps that
   * size themselves on start (browsers, editors) undo the first placement.
   */
  async #place(hwnd: number, rect: RawRect, maximize: boolean, fresh: boolean): Promise<OsResult> {
    try {
      await this.#call("place", { hwnd, rect, maximize }, placedSchema);
      if (!fresh) return ok();
      for (let check = 0; check < 2; check++) {
        await this.#sleep(this.#timing.settleMs);
        const now = (await this.#windows(false)).find((w) => w.hwnd === hwnd);
        if (!now) return failed("The window closed right after it opened.");
        if (maximize ? now.maximized : near(now.rect, rect)) return ok();
        await this.#call("place", { hwnd, rect, maximize }, placedSchema);
      }
      // As close as the app allows (some have a minimum size).
      return ok();
    } catch (err) {
      return failed(placeFailure(err));
    }
  }
}
