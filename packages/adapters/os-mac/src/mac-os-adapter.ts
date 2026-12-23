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
  isAppWindow,
  isShownAppWindow,
  matchesExpect,
  near,
  pickExisting,
  pickLaunched,
  pickRunning,
  placementKey,
  points,
  type Remembered,
  toWindowInfo,
} from "./desk.ts";
import { MAC_HOTKEYS } from "./keys.ts";
import {
  appQuery,
  type Expect,
  type LaunchPlan,
  type PlanResult,
  planApp,
  planFolder,
  planTerminal,
  planUrl,
} from "./launch.ts";
import { macStartFailure, spawnMacHelper } from "./mac-helper.ts";
import {
  type AppInfo,
  appInfoSchema,
  launchedSchema,
  type RawMonitor,
  type RawRect,
  type RawWindow,
  rawMonitorSchema,
  type WindowList,
  windowListSchema,
} from "./protocol.ts";

/**
 * The OsAdapter for macOS 11 and later (M3-T02). AppKit, Quartz, the
 * Accessibility API, and Carbon hotkeys run in one long-lived helper
 * (helper.m, built on the Mac on first use). This class decides; the
 * helper only does. Design: DECISIONS.md "mac adapter (M3-T02)".
 */

const CAPABILITIES: OsCapabilities = {
  hotkeys: true,
  windowLayout: true,
  // No public API makes or switches Spaces: extra layout screens share real ones.
  virtualDesktops: false,
  monitors: true,
  notifications: true,
  focusWindow: true,
  windowList: true,
};

export interface MacTiming {
  /** Longest wait for a new app's first window. */
  launchMs: number;
  /** The wait when the app already had a window (it may take the request in that one). */
  runningMs: number;
  /** How often to look for the new window. */
  pollMs: number;
  /** After placing a new window: apps that size themselves on start do it by then. */
  settleMs: number;
  /** Helper start, building it the first time included. */
  readyMs: number;
  requestMs: number;
  /** Starting an app can wait on macOS asking the owner something. */
  slowRequestMs: number;
  /** Display changes come in bursts. */
  displaysDebounceMs: number;
}

export const DEFAULT_TIMING: MacTiming = {
  launchMs: 20_000,
  runningMs: 5_000,
  pollMs: 250,
  settleMs: 700,
  readyMs: 240_000,
  requestMs: 15_000,
  slowRequestMs: 60_000,
  displaysDebounceMs: 500,
};

/** Shows a notification. The default asks osascript, which every Mac has. */
export type Notifier = (title: string, body: string) => Promise<void>;

export interface MacOsAdapterOptions {
  configDir: string;
  /** For `~` in paths. Default: the user's home. */
  home?: string;
  clock?: Clock;
  /** Tests script the helper; default builds and runs the real one. */
  spawnHelper?: SpawnHelper;
  timing?: Partial<MacTiming>;
  notifier?: Notifier;
  /**
   * Show macOS's Accessibility prompt when access is missing. Default true;
   * tests on a developer's Mac turn it off.
   */
  promptForAccess?: boolean;
  /** Trouble with no caller to tell: a helper that stopped, a hotkey lost on restart. */
  onError?: (err: unknown) => void;
}

export const ACCESS_MESSAGE =
  "macOS has not given DeskOS Accessibility access, so it cannot move windows. Turn it on in System Settings, Privacy & Security, Accessibility, for the app DeskOS runs in (Terminal, for example), then open the mode again.";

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
    scale: m.scale,
  };
}

export const osascriptNotifier: Notifier = async (title, body) => {
  const r = await runProcess(
    "/usr/bin/osascript",
    [
      "-e",
      "on run argv",
      "-e",
      "display notification (item 2 of argv) with title (item 1 of argv)",
      "-e",
      "end run",
      title,
      body,
    ],
    { timeoutMs: 15_000 },
  );
  if (r.code !== 0) throw new Error(firstLine(r.stderr) || "macOS did not show the notification.");
};

/** Names what was asked for: the folder or file, else the page, else the app. */
function launchFailure(plan: LaunchPlan, err: unknown): string {
  const l = plan.launch;
  const what = l.files?.[0] ?? l.url ?? l.args?.at(-1) ?? l.app ?? "it";
  return `Could not open ${what}: ${messageOf(err)}`;
}

export class MacOsAdapter implements OsAdapter {
  readonly platform = "mac" as const;
  readonly #configDir: string;
  readonly #home: string;
  readonly #timing: MacTiming;
  readonly #clock: Clock;
  readonly #notify: Notifier;
  readonly #session: HelperSession;
  /** macOS shows its Accessibility prompt once; asking more often only nags. */
  #asked: boolean;
  /** The window each placement put in place last time, for running a mode again (F2 AC4). */
  readonly #remembered = new Map<string, Remembered>();

  constructor(opts: MacOsAdapterOptions) {
    this.#configDir = opts.configDir;
    this.#home = opts.home ?? os.homedir();
    this.#clock = opts.clock ?? systemClock;
    this.#timing = { ...DEFAULT_TIMING, ...opts.timing };
    this.#notify = opts.notifier ?? osascriptNotifier;
    this.#asked = opts.promptForAccess === false;
    const configDir = opts.configDir;
    this.#session = new HelperSession({
      name: "Mac helper",
      spawn: opts.spawnHelper ?? (() => spawnMacHelper(configDir)),
      clock: this.#clock,
      timing: this.#timing,
      hotkeys: MAC_HOTKEYS,
      monitors: () => this.listMonitors(),
      onError: opts.onError ?? (() => {}),
      startFailure: macStartFailure,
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
      const r = await this.#session.call(
        "focus",
        { window: Number(ref.id) },
        z.object({ focused: z.boolean() }),
      );
      return r.focused ? ok() : failed("macOS kept another window in front.");
    } catch (err) {
      return failed(await this.#placeFailure(err));
    }
  }

  async listMonitors(): Promise<OsResult<Monitor[]>> {
    try {
      const raw = await this.#monitors();
      if (raw.length === 0) return failed("No screen was found.");
      return ok(raw.map(toMonitor));
    } catch (err) {
      return failed(messageOf(err));
    }
  }

  async listWindows(): Promise<OsResult<WindowInfo[]>> {
    try {
      const list = await this.#windows();
      // Without access the list has no titles or files: still the apps and where they are.
      if (!list.trusted) await this.#askForAccess();
      const monitors = await this.#monitors();
      const out: WindowInfo[] = [];
      for (const w of list.windows) {
        if (!isShownAppWindow(w)) continue;
        const info = toWindowInfo(w, monitors, this.#home);
        if (info) out.push(info);
      }
      return ok(out);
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
    try {
      await this.#notify(parsed.data.title, parsed.data.body ?? "");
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

  #monitors(): Promise<RawMonitor[]> {
    return this.#session.call("monitors", {}, z.array(rawMonitorSchema));
  }

  /** Reading through Accessibility costs a call per app: only the apps that matter, when known. */
  #windows(bundleIds?: readonly string[]): Promise<WindowList> {
    return this.#session.call(
      "windows",
      bundleIds === undefined ? {} : { bundles: [...bundleIds] },
      windowListSchema,
    );
  }

  async #findApp(name: string): Promise<AppInfo | null> {
    try {
      return await this.#session.call("findApp", { name }, appInfoSchema.nullable());
    } catch {
      return null;
    }
  }

  async #browser(): Promise<AppInfo | null> {
    try {
      return await this.#session.call("defaultBrowser", {}, appInfoSchema.nullable());
    } catch {
      return null;
    }
  }

  /** Shows macOS's own prompt, once. It names the app DeskOS runs in. */
  async #askForAccess(): Promise<void> {
    if (this.#asked) return;
    this.#asked = true;
    try {
      await this.#session.call("access", { prompt: true }, z.object({ trusted: z.boolean() }));
    } catch {
      // The placement still says what to do.
    }
  }

  async #placeFailure(err: unknown): Promise<string> {
    switch (codeOf(err)) {
      case "access":
        await this.#askForAccess();
        return ACCESS_MESSAGE;
      case "gone":
        return "That window is closed.";
      case "fullscreen":
        return "That window is in full screen. Leave full screen, then open the mode again.";
      case "busy":
        return "The app did not answer in time. Open the mode again in a moment.";
      case "fixed":
        return "This app does not let DeskOS move its window.";
      default:
        return messageOf(err);
    }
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
      return unsupported("virtual desktops (Spaces)", this.platform);
    }
    if (!monitors.some((m) => m.id === placement.monitorId)) {
      return failed(`Monitor ${placement.monitorId} is not connected.`);
    }
    const planned = await this.#plan(placement.open);
    if (!planned.ok) return planned;
    const plan = planned.value;
    const key = placementKey(modeId, index, placement.open);
    const list = await this.#windows(plan.expect.bundleIds);
    let target = pickExisting(
      list.windows,
      claimed,
      placement.open,
      plan.expect,
      this.#remembered.get(key),
    );
    const fresh = target === null;
    if (target === null) {
      const launched = await this.#launch(plan, list.windows, claimed);
      if (!launched.ok) return launched;
      target = launched.value;
    }
    claimed.add(target.id);
    this.#remembered.set(key, { id: target.id, pid: target.pid });
    return this.#place(target, points(placement.rect), fresh);
  }

  async #plan(open: OpenTarget): Promise<OsResult<LaunchPlan>> {
    let r: PlanResult;
    switch (open.kind) {
      case "folder":
        r = planFolder(open.path, this.#home);
        break;
      case "terminal":
        r = planTerminal(open.cwd, this.#home);
        break;
      case "url":
        r = planUrl(open.url, await this.#browser());
        break;
      case "app": {
        const query = appQuery(open.app, this.#home);
        r = planApp(open.app, open.path, this.#home, query ? await this.#findApp(query) : null);
        break;
      }
      case "deskos":
        return unsupported("opening DeskOS views from a mode", this.platform);
    }
    return r.ok ? ok(r.plan) : failed(r.message);
  }

  async #launch(
    plan: LaunchPlan,
    before: readonly RawWindow[],
    claimed: ReadonlySet<number>,
  ): Promise<OsResult<RawWindow>> {
    const seen = new Set(before.map((w) => w.id));
    const running = before.some((w) => isAppWindow(w) && matchesExpect(w, plan.expect));
    let pid = 0;
    let expect: Expect = plan.expect;
    try {
      const started = await this.#session.call(
        "launch",
        { ...plan.launch },
        launchedSchema,
        this.#timing.slowRequestMs,
      );
      pid = started.pid;
      // Opened with whatever macOS picked: wait for that app's window.
      if (expect.bundleIds.length === 0 && started.bundleId !== "") {
        expect = { ...expect, bundleIds: [started.bundleId.toLowerCase()] };
      }
    } catch (err) {
      return failed(launchFailure(plan, err));
    }
    const waitMs = running ? this.#timing.runningMs : this.#timing.launchMs;
    const deadline = this.#clock.now() + waitMs;
    let windows = before;
    while (this.#clock.now() < deadline) {
      await this.#session.sleep(this.#timing.pollMs);
      windows = (await this.#windows(expect.bundleIds)).windows;
      const found = pickLaunched(windows, seen, claimed, expect, pid);
      if (found) return ok(found);
    }
    const taken = pickRunning(windows, claimed, expect);
    if (taken) return ok(taken);
    return failed(
      `It started, but no window appeared within ${Math.round(waitMs / 1000)} seconds to place.`,
    );
  }

  /**
   * Places the window and brings it forward. A new one is checked again
   * shortly after: apps that size themselves on start undo the first move.
   */
  async #place(w: RawWindow, rect: RawRect, fresh: boolean): Promise<OsResult> {
    const args = { window: w.id, pid: w.pid, rect, raise: true };
    try {
      await this.#session.call("place", args, placedSchema);
      if (!fresh) return ok();
      for (let check = 0; check < 2; check++) {
        await this.#session.sleep(this.#timing.settleMs);
        const now = (await this.#windows([w.bundleId])).windows.find((x) => x.id === w.id);
        if (!now) return failed("The window closed right after it opened.");
        if (near(now.rect, rect)) return ok();
        await this.#session.call("place", args, placedSchema);
      }
      // As close as the app allows (some have a minimum size).
      return ok();
    } catch (err) {
      const message = await this.#placeFailure(err);
      return failed(
        codeOf(err) === "gone" ? "The window closed before it could be placed." : message,
      );
    }
  }
}
