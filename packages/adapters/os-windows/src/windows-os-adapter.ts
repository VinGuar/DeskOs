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
  parseHotkey,
  type ResolvedMode,
  resolvedModeSchema,
  systemClock,
  type TimerHandle,
  unsupported,
  type WindowInfo,
  type WindowRef,
} from "@deskos/core";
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
import {
  HelperClient,
  HelperError,
  type HelperEvent,
  type SpawnHelper,
  spawnPowerShellHelper,
} from "./helper-client.ts";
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

interface Binding {
  readonly id: number;
  readonly combo: string;
  readonly modifiers: number;
  readonly vk: number;
  readonly callback: () => void;
}

const placedSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function win32Of(err: unknown): number | undefined {
  return err instanceof HelperError ? err.win32 : undefined;
}

function codeOf(err: unknown): string | undefined {
  return err instanceof HelperError ? err.code : undefined;
}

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

/** Windows keeps toast tags short; the same tag still replaces the same toast. */
export function toastTag(tag: string): string {
  return createHash("sha256").update(tag).digest("hex").slice(0, 16);
}

function launchFailure(plan: LaunchPlan, err: unknown): string {
  switch (win32Of(err)) {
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
  if (win32Of(err) === 5) {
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
  readonly #spawn: SpawnHelper;
  readonly #timing: WindowsTiming;
  readonly #onError: (err: unknown) => void;
  #helper: HelperClient | null = null;
  #closed = false;
  #upSince = 0;
  #restarts = 0;
  #restartTimer: TimerHandle | null = null;
  /** Live hotkeys by canonical combo. */
  readonly #bindings = new Map<string, Binding>();
  /** Combos whose registration is in flight. */
  readonly #registering = new Set<string>();
  #nextHotkey = 1;
  readonly #monitorListeners = new Set<(monitors: Monitor[]) => void>();
  #displaysTimer: TimerHandle | null = null;
  #apps: { readonly list: RawApp[]; readonly at: number } | null = null;
  /** The window each placement put in place last time, for running a mode again (F2 AC4). */
  readonly #remembered = new Map<string, Remembered>();
  /** One mode at a time: launches running side by side cannot tell their windows apart. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(opts: WindowsOsAdapterOptions) {
    this.#configDir = opts.configDir;
    this.#home = opts.home ?? os.homedir();
    this.#clock = opts.clock ?? systemClock;
    this.#spawn = opts.spawnHelper ?? spawnPowerShellHelper;
    this.#timing = { ...DEFAULT_TIMING, ...opts.timing };
    this.#onError = opts.onError ?? (() => {});
  }

  capabilities(): OsCapabilities {
    return { ...CAPABILITIES };
  }

  configDir(): string {
    return this.#configDir;
  }

  async registerHotkey(combo: string, callback: () => void): Promise<OsResult<Disposable>> {
    let canonical: string;
    let code: { modifiers: number; vk: number };
    try {
      const hotkey = parseHotkey(combo);
      canonical = hotkey.combo;
      code = hotkeyCode(hotkey);
    } catch (err) {
      return failed(messageOf(err));
    }
    const label = windowsLabel(canonical);
    if (this.#bindings.has(canonical) || this.#registering.has(canonical)) {
      return failed(`${label} is already registered`);
    }
    const id = this.#nextHotkey++;
    this.#registering.add(canonical);
    try {
      await this.#call("registerHotkey", { hotkey: id, ...code }, z.null());
    } catch (err) {
      return failed(
        codeOf(err) === "taken"
          ? `${label} is already used by Windows or another app.`
          : `Could not register ${label}: ${messageOf(err)}`,
      );
    } finally {
      this.#registering.delete(canonical);
    }
    const binding: Binding = { id, combo: canonical, ...code, callback };
    this.#bindings.set(canonical, binding);
    let disposed = false;
    return ok({
      dispose: () => {
        if (disposed) return;
        disposed = true;
        if (this.#bindings.get(canonical) === binding) this.#bindings.delete(canonical);
        // A helper that is gone took the hotkey with it.
        const helper = this.#helper;
        if (helper?.alive) helper.request("unregisterHotkey", { hotkey: id }).catch(() => {});
      },
    });
  }

  openMode(mode: ResolvedMode): Promise<OsResult<PlacementReport[]>> {
    const run = this.#queue.then(() => this.#openMode(mode));
    this.#queue = run.catch(() => {});
    return run;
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
    this.#monitorListeners.add(callback);
    // Display changes arrive through the helper, so it has to run.
    this.#start().ready.catch((err: unknown) => this.#onError(err));
    let disposed = false;
    return {
      dispose: () => {
        if (disposed) return;
        disposed = true;
        this.#monitorListeners.delete(callback);
      },
    };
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
    this.#closed = true;
    this.#restartTimer?.cancel();
    this.#restartTimer = null;
    this.#displaysTimer?.cancel();
    this.#displaysTimer = null;
    this.#bindings.clear();
    this.#monitorListeners.clear();
    this.#helper?.close();
    this.#helper = null;
  }

  // ---- The helper ------------------------------------------------------

  #start(): HelperClient {
    if (this.#helper?.alive) return this.#helper;
    const helper = new HelperClient({
      spawn: this.#spawn,
      clock: this.#clock,
      readyTimeoutMs: this.#timing.readyMs,
      onEvent: (event) => this.#event(event),
      onExit: () => this.#lost(helper),
    });
    this.#helper = helper;
    helper.ready.then(
      () => this.#rebind(helper),
      () => {
        if (this.#helper === helper) this.#helper = null;
      },
    );
    return helper;
  }

  async #ready(): Promise<HelperClient> {
    if (this.#closed) throw new HelperError("DeskOS stopped using this desk.", "closed");
    const helper = this.#start();
    await helper.ready;
    return helper;
  }

  async #call<T>(
    op: string,
    args: Readonly<Record<string, unknown>>,
    schema: z.ZodType<T>,
    timeoutMs = this.#timing.requestMs,
  ): Promise<T> {
    const helper = await this.#ready();
    const value = await helper.request(op, args, timeoutMs);
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      throw new HelperError(`The Windows helper gave an unexpected answer (${op}).`, "bad_reply");
    }
    return parsed.data;
  }

  /** After a restart: the hotkeys the last helper held. */
  async #rebind(helper: HelperClient): Promise<void> {
    this.#upSince = this.#clock.now();
    for (const b of this.#bindings.values()) {
      try {
        await helper.request("registerHotkey", { hotkey: b.id, modifiers: b.modifiers, vk: b.vk });
      } catch (err) {
        this.#onError(
          new Error(
            `Hotkey ${b.combo} was lost when the Windows helper restarted: ${messageOf(err)}`,
          ),
        );
      }
    }
  }

  #lost(helper: HelperClient): void {
    if (this.#helper === helper) this.#helper = null;
    if (this.#closed || this.#bindings.size === 0) return;
    // Hotkeys need a helper even when nothing calls: start another, backing off if it keeps dying.
    if (this.#clock.now() - this.#upSince > 60_000) this.#restarts = 0;
    const delay = Math.min(60_000, 1000 * 2 ** this.#restarts);
    this.#restarts += 1;
    this.#onError(new Error("The Windows helper stopped; starting it again for the hotkeys."));
    this.#restartTimer?.cancel();
    this.#restartTimer = this.#clock.setTimeout(() => {
      this.#restartTimer = null;
      if (!this.#closed) this.#start().ready.catch((err: unknown) => this.#onError(err));
    }, delay);
  }

  #event(event: HelperEvent): void {
    if (event.type === "hotkey") {
      for (const b of this.#bindings.values()) {
        if (b.id !== event.hotkey) continue;
        try {
          b.callback();
        } catch (err) {
          this.#onError(err);
        }
      }
      return;
    }
    this.#displaysTimer?.cancel();
    this.#displaysTimer = this.#clock.setTimeout(() => {
      this.#displaysTimer = null;
      this.#announceMonitors().catch((err: unknown) => this.#onError(err));
    }, this.#timing.displaysDebounceMs);
  }

  async #announceMonitors(): Promise<void> {
    if (this.#monitorListeners.size === 0) return;
    const monitors = await this.listMonitors();
    if (!monitors.ok) return;
    for (const listener of [...this.#monitorListeners]) {
      try {
        listener(monitors.value);
      } catch (err) {
        this.#onError(err);
      }
    }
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
    return new Promise((resolve) => this.#clock.setTimeout(resolve, ms));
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
