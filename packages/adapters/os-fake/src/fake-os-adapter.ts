import {
  type Disposable,
  failed,
  type Monitor,
  monitorSchema,
  notificationSchema,
  type OsAdapter,
  type OsCapabilities,
  type OsNotification,
  type OsResult,
  ok,
  type PlacementReport,
  parseHotkey,
  type ResolvedMode,
  resolvedModeSchema,
  unsupported,
  type WindowInfo,
  type WindowRef,
  windowInfoSchema,
} from "@deskos/core";

export type FakeOsCall =
  | { op: "registerHotkey"; combo: string }
  | { op: "unregisterHotkey"; combo: string }
  | { op: "openMode"; modeId: string }
  | { op: "open"; index: number; monitorId: string; desktop?: number; target: string }
  | { op: "focusWindow"; id: string }
  | { op: "listMonitors" }
  | { op: "listWindows" }
  | { op: "notify"; title: string };

export interface FakeOsAdapterOptions {
  configDir?: string;
  monitors?: Monitor[];
  capabilities?: Partial<OsCapabilities>;
  /** Open windows, front to back, for "save current layout". Default none. */
  windows?: WindowInfo[];
}

const ALL: OsCapabilities = {
  hotkeys: true,
  windowLayout: true,
  virtualDesktops: true,
  monitors: true,
  notifications: true,
  focusWindow: true,
  windowList: true,
};

/** One 1920x1080 primary monitor. */
export const DEFAULT_MONITOR: Monitor = Object.freeze({
  id: "m1",
  primary: true,
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  workArea: { x: 0, y: 0, width: 1920, height: 1040 },
  scale: 1,
});

/**
 * Records every call in order (F2 AC1). Capabilities can be switched off to
 * exercise "not supported here"; `failNext` injects a failure. Also the
 * adapter for platforms with no real one.
 */
export class FakeOsAdapter implements OsAdapter {
  readonly platform = "fake" as const;
  readonly calls: FakeOsCall[] = [];
  readonly notifications: OsNotification[] = [];
  caps: OsCapabilities;
  #configDir: string;
  #monitors: Monitor[];
  #windows: WindowInfo[];
  readonly #hotkeys = new Map<string, () => void>();
  readonly #monitorListeners = new Set<(m: Monitor[]) => void>();
  readonly #failNext = new Set<FakeOsCall["op"]>();

  constructor(opts: FakeOsAdapterOptions = {}) {
    this.#configDir = opts.configDir ?? "fake-config";
    this.#monitors = (opts.monitors ?? [DEFAULT_MONITOR]).map((m) => monitorSchema.parse(m));
    this.#windows = (opts.windows ?? []).map((w) => windowInfoSchema.parse(w));
    this.caps = { ...ALL, ...opts.capabilities };
  }

  capabilities(): OsCapabilities {
    return { ...this.caps };
  }

  configDir(): string {
    return this.#configDir;
  }

  /** The next call of this kind fails. */
  failNext(op: FakeOsCall["op"]): void {
    this.#failNext.add(op);
  }

  async registerHotkey(combo: string, callback: () => void): Promise<OsResult<Disposable>> {
    if (!this.caps.hotkeys) return unsupported("global hotkeys", this.platform);
    let normalized: string;
    try {
      normalized = parseHotkey(combo).combo;
    } catch (err) {
      return failed(err instanceof Error ? err.message : String(err));
    }
    this.calls.push({ op: "registerHotkey", combo: normalized });
    if (this.#take("registerHotkey")) return failed(`could not register ${normalized}`);
    if (this.#hotkeys.has(normalized)) return failed(`${normalized} is already registered`);
    this.#hotkeys.set(normalized, callback);
    let disposed = false;
    return ok({
      dispose: () => {
        if (disposed) return;
        disposed = true;
        this.#hotkeys.delete(normalized);
        this.calls.push({ op: "unregisterHotkey", combo: normalized });
      },
    });
  }

  /** Simulates the user pressing a combo. Returns whether anything was bound to it. */
  press(combo: string): boolean {
    const cb = this.#hotkeys.get(parseHotkey(combo).combo);
    cb?.();
    return cb !== undefined;
  }

  get hotkeys(): string[] {
    return [...this.#hotkeys.keys()].sort();
  }

  async openMode(mode: ResolvedMode): Promise<OsResult<PlacementReport[]>> {
    const parsed = resolvedModeSchema.safeParse(mode);
    if (!parsed.success) return failed("mode is not a valid resolved layout");
    this.calls.push({ op: "openMode", modeId: parsed.data.id });
    if (this.#take("openMode")) return failed(`could not open mode ${parsed.data.id}`);
    const known = new Set(this.#monitors.map((m) => m.id));
    const reports: PlacementReport[] = parsed.data.placements.map((p, index) => {
      if (!known.has(p.monitorId)) {
        return { index, result: failed(`no monitor ${p.monitorId}`) };
      }
      if (p.desktop !== undefined && !this.caps.virtualDesktops) {
        return { index, result: unsupported("virtual desktops", this.platform) };
      }
      if (!this.caps.windowLayout) {
        return { index, result: unsupported("window placement", this.platform) };
      }
      this.calls.push({
        op: "open",
        index,
        monitorId: p.monitorId,
        ...(p.desktop === undefined ? {} : { desktop: p.desktop }),
        target: describe(p.open),
      });
      return { index, result: ok() };
    });
    return ok(reports);
  }

  async focusWindow(ref: WindowRef): Promise<OsResult> {
    if (!this.caps.focusWindow) return unsupported("focusing windows", this.platform);
    this.calls.push({ op: "focusWindow", id: ref.id });
    return this.#take("focusWindow") ? failed(`no window ${ref.id}`) : ok();
  }

  async listMonitors(): Promise<OsResult<Monitor[]>> {
    if (!this.caps.monitors) return unsupported("listing monitors", this.platform);
    this.calls.push({ op: "listMonitors" });
    if (this.#take("listMonitors")) return failed("could not read the display layout");
    return ok(this.#monitors.map((m) => ({ ...m })));
  }

  async listWindows(): Promise<OsResult<WindowInfo[]>> {
    if (!this.caps.windowList) return unsupported("listing windows", this.platform);
    this.calls.push({ op: "listWindows" });
    if (this.#take("listWindows")) return failed("could not read the open windows");
    return ok(this.#windows.map((w) => structuredClone(w)));
  }

  /** Simulates the owner arranging windows. */
  setWindows(windows: WindowInfo[]): void {
    this.#windows = windows.map((w) => windowInfoSchema.parse(w));
  }

  onMonitorsChanged(callback: (monitors: Monitor[]) => void): Disposable {
    this.#monitorListeners.add(callback);
    return {
      dispose: () => {
        this.#monitorListeners.delete(callback);
      },
    };
  }

  /** Simulates plugging in or removing monitors. */
  setMonitors(monitors: Monitor[]): void {
    this.#monitors = monitors.map((m) => monitorSchema.parse(m));
    for (const cb of this.#monitorListeners) cb(this.#monitors.map((m) => ({ ...m })));
  }

  async notify(notification: OsNotification): Promise<OsResult> {
    if (!this.caps.notifications) return unsupported("notifications", this.platform);
    const parsed = notificationSchema.safeParse(notification);
    if (!parsed.success) return failed("notification is not valid");
    this.calls.push({ op: "notify", title: parsed.data.title });
    if (this.#take("notify")) return failed("notification was not delivered");
    this.notifications.push(parsed.data);
    return ok();
  }

  #take(op: FakeOsCall["op"]): boolean {
    return this.#failNext.delete(op);
  }
}

function describe(target: ResolvedMode["placements"][number]["open"]): string {
  switch (target.kind) {
    case "app":
      return target.path ? `app:${target.app}:${target.path}` : `app:${target.app}`;
    case "url":
      return `url:${target.url}`;
    case "folder":
      return `folder:${target.path}`;
    case "terminal":
      return `terminal:${target.cwd}`;
    case "deskos":
      return `deskos:${target.view}`;
  }
}
