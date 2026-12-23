import os from "node:os";
import path from "node:path";
import type {
  Disposable,
  Monitor,
  OsAdapter,
  OsCapabilities,
  OsNotification,
  OsResult,
  PlacementReport,
  Platform,
  ResolvedMode,
  WindowInfo,
  WindowRef,
} from "@deskos/core";
import { unsupported } from "@deskos/core";
import { LinuxOsAdapter } from "@deskos/os-linux";
import { MacOsAdapter } from "@deskos/os-mac";
import { WindowsOsAdapter } from "@deskos/os-windows";

/** Maps Node's platform names to DeskOS's. Anything else runs as `linux` (best effort). */
export function platformOf(nodePlatform: NodeJS.Platform): Exclude<Platform, "fake"> {
  if (nodePlatform === "darwin") return "mac";
  if (nodePlatform === "win32") return "windows";
  return "linux";
}

/**
 * Install-level config dir. `DESKOS_HOME` wins; otherwise the platform's
 * usual per-user location. Pure, so all three platforms are tested on every OS.
 */
export function userConfigDir(
  platform: Exclude<Platform, "fake">,
  env: Readonly<Record<string, string | undefined>>,
  home: string,
  pathApi: path.PlatformPath = path,
): string {
  if (env.DESKOS_HOME) return pathApi.resolve(env.DESKOS_HOME);
  if (platform === "windows") {
    return pathApi.join(env.APPDATA ?? pathApi.join(home, "AppData", "Roaming"), "DeskOS");
  }
  if (platform === "mac") return pathApi.join(home, "Library", "Application Support", "DeskOS");
  return pathApi.join(env.XDG_CONFIG_HOME ?? pathApi.join(home, ".config"), "deskos");
}

const NONE: OsCapabilities = {
  hotkeys: false,
  windowLayout: false,
  virtualDesktops: false,
  monitors: false,
  notifications: false,
  focusWindow: false,
  windowList: false,
};

/**
 * Paths only: every desktop action is unsupported, which callers already
 * handle (never an exception). What runs where no desk adapter exists yet.
 */
export class SystemOsAdapter implements OsAdapter {
  readonly platform: Exclude<Platform, "fake">;
  readonly #configDir: string;

  constructor(
    opts: {
      platform?: NodeJS.Platform;
      env?: Readonly<Record<string, string | undefined>>;
      home?: string;
    } = {},
  ) {
    this.platform = platformOf(opts.platform ?? process.platform);
    this.#configDir = userConfigDir(
      this.platform,
      opts.env ?? process.env,
      opts.home ?? os.homedir(),
    );
  }

  capabilities(): OsCapabilities {
    return { ...NONE };
  }

  configDir(): string {
    return this.#configDir;
  }

  async registerHotkey(_combo: string, _callback: () => void): Promise<OsResult<Disposable>> {
    return unsupported("global hotkeys", this.platform);
  }

  async openMode(_mode: ResolvedMode): Promise<OsResult<PlacementReport[]>> {
    return unsupported("opening modes", this.platform);
  }

  async focusWindow(_ref: WindowRef): Promise<OsResult> {
    return unsupported("focusing windows", this.platform);
  }

  async listMonitors(): Promise<OsResult<Monitor[]>> {
    return unsupported("listing monitors", this.platform);
  }

  async listWindows(): Promise<OsResult<WindowInfo[]>> {
    return unsupported("listing windows", this.platform);
  }

  onMonitorsChanged(_callback: (monitors: Monitor[]) => void): Disposable {
    return { dispose: () => {} };
  }

  async notify(_notification: OsNotification): Promise<OsResult> {
    return unsupported("notifications", this.platform);
  }
}

export interface SystemOsAdapterOptions {
  /** Trouble with no caller to tell: a helper that stopped, a hotkey lost on restart. */
  onError?: (err: unknown) => void;
  /** macOS: show the Accessibility prompt when access is missing. Default true; tests say false. */
  promptForAccess?: boolean;
}

/**
 * The adapter for the machine DeskOS runs on: the Windows adapter on
 * Windows (M3-T03), the Mac adapter on macOS (M3-T02), the Linux adapter
 * elsewhere (M3-T04; X11 only, it answers "not supported" on Wayland and
 * without a graphical session).
 */
export function createSystemOsAdapter(opts: SystemOsAdapterOptions = {}): OsAdapter {
  const system = new SystemOsAdapter();
  const onError = opts.onError ? { onError: opts.onError } : {};
  if (system.platform === "windows") {
    return new WindowsOsAdapter({ configDir: system.configDir(), ...onError });
  }
  if (system.platform === "mac") {
    return new MacOsAdapter({
      configDir: system.configDir(),
      ...onError,
      ...(opts.promptForAccess === undefined ? {} : { promptForAccess: opts.promptForAccess }),
    });
  }
  return new LinuxOsAdapter({ configDir: system.configDir(), ...onError });
}
