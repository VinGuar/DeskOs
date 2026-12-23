import type { HelperProcess } from "@deskos/os-helper";
import {
  type ScriptedAnswer,
  ScriptedHelperProcess,
  type ScriptedStart,
} from "@deskos/os-helper/testing";
import type { DesktopEntry } from "./desktop-entries.ts";
import type { LinuxLaunch } from "./launch.ts";
import type { RawMonitor, RawRect, RawWindow } from "./protocol.ts";
import type { LinuxSystem } from "./system.ts";

/**
 * A Linux desk for tests on every OS: the helper protocol answered the way
 * helper.py answers it, and a machine with files, programs, and desktop
 * entries. Started apps make windows appear after a few listings.
 */

export interface FakeFailure {
  readonly error: string;
  readonly code?: string;
}

let nextId = 0x3a00001;

export function rawWindow(over: Partial<RawWindow> = {}): RawWindow {
  return {
    id: nextId++,
    pid: 300,
    wmClass: ["code", "Code"],
    title: "Window",
    types: ["_NET_WM_WINDOW_TYPE_NORMAL"],
    states: [],
    desktop: 0,
    viewable: true,
    managed: true,
    rect: { x: 100, y: 100, width: 800, height: 600 },
    exe: "/usr/share/code/code",
    ...over,
  };
}

/** A 1920x1080 screen with a 32 px top bar. */
export const MONITOR_1: RawMonitor = {
  id: "eDP-1",
  primary: true,
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  workArea: { x: 0, y: 32, width: 1920, height: 1048 },
  scale: 1,
};

/** A 2560x1440 screen to the right. */
export const MONITOR_2: RawMonitor = {
  id: "DP-1",
  primary: false,
  bounds: { x: 1920, y: 0, width: 2560, height: 1440 },
  workArea: { x: 1920, y: 0, width: 2560, height: 1440 },
  scale: 1,
};

export function entry(over: Partial<DesktopEntry> & { id: string }): DesktopEntry {
  return {
    file: `/usr/share/applications/${over.id}.desktop`,
    name: over.id,
    exec: [over.id],
    mimeTypes: [],
    terminal: false,
    noDisplay: false,
    ...over,
  };
}

export const CODE = entry({
  id: "code",
  name: "Visual Studio Code",
  exec: ["/usr/share/code/code", "%F"],
  startupWMClass: "Code",
});
export const FILES = entry({
  id: "org.gnome.Nautilus",
  name: "Files",
  exec: ["nautilus", "--new-window", "%U"],
  mimeTypes: ["inode/directory"],
});
export const FIREFOX = entry({
  id: "firefox",
  name: "Firefox Web Browser",
  exec: ["firefox", "%u"],
  mimeTypes: ["x-scheme-handler/https", "text/html"],
});

/** The machine around the X server: files, PATH, desktop entries, started programs. */
export class FakeLinuxSystem implements LinuxSystem {
  files: Record<string, string> = {};
  executables = new Set<string>(["/usr/bin/python3", "/usr/bin/xdg-open", "/usr/bin/notify-send"]);
  links: Record<string, string> = {};
  entries: DesktopEntry[] = [];
  readonly started: (LinuxLaunch & { env: NodeJS.ProcessEnv })[] = [];
  scans = 0;
  /** What starting a program does; returns its pid. Throws to refuse. */
  onStart: (launch: LinuxLaunch) => number = () => 900;

  readText(file: string): string | null {
    return this.files[file] ?? null;
  }

  isExecutable(file: string): boolean {
    return this.executables.has(file);
  }

  realpath(file: string): string | null {
    return this.links[file] ?? (this.executables.has(file) ? file : null);
  }

  scanEntries(): DesktopEntry[] {
    this.scans++;
    return [...this.entries];
  }

  async start(launch: LinuxLaunch, env: NodeJS.ProcessEnv): Promise<number> {
    this.started.push({ ...launch, env });
    return this.onStart(launch);
  }
}

export class FakeLinuxDesk {
  monitors: RawMonitor[] = [MONITOR_1];
  /** Front to back. */
  windows: RawWindow[] = [];
  desktop = 0;
  desktops = 4;
  /** A window manager is running (EWMH). */
  managed = true;
  /** The window manager adds desktops when asked. */
  growsDesktops = false;
  readonly requests: { op: string; args: Record<string, unknown> }[] = [];
  readonly hotkeys = new Map<number, { modifiers: number; keysym: number }>();
  /** `modifiers:keysym` pairs another program holds. */
  readonly taken = new Set<string>();
  /** Keysyms this keyboard has no key for. */
  readonly missing = new Set<number>();
  readonly system = new FakeLinuxSystem();
  /** What a start opens: a window that shows up after some listings, or nothing. */
  onStart: (launch: LinuxLaunch) => { window: RawWindow; afterListings?: number } | null = () =>
    null;
  /** Runs after each placement: an app that resizes itself, say. */
  afterPlace: (w: RawWindow) => void = () => {};
  readonly processes: ScriptedHelperProcess[] = [];
  start: ScriptedStart = "ready";
  readonly #failNext = new Map<string, FakeFailure | "hang">();
  #arriving: { window: RawWindow; listings: number }[] = [];

  constructor() {
    this.system.onStart = (launch) => {
      const opened = this.onStart(launch);
      if (!opened) return 900;
      this.#arriving.push({ window: opened.window, listings: opened.afterListings ?? 2 });
      return opened.window.pid;
    };
  }

  readonly spawn = (): HelperProcess => {
    // X frees a client's grabs when it disconnects.
    const p = new ScriptedHelperProcess(
      (op, args) => this.answer(op, args),
      this.start,
      () => this.hotkeys.clear(),
    );
    this.processes.push(p);
    return p;
  };

  get helper(): ScriptedHelperProcess {
    const p = this.processes.at(-1);
    if (!p) throw new Error("no helper started");
    return p;
  }

  failNext(op: string, failure: FakeFailure | "hang"): void {
    this.#failNext.set(op, failure);
  }

  ops(): string[] {
    return this.requests.map((r) => r.op);
  }

  window(id: number): RawWindow | undefined {
    return this.windows.find((w) => w.id === id);
  }

  answer(op: string, args: Record<string, unknown>): ScriptedAnswer {
    this.requests.push({ op, args });
    const failure = this.#failNext.get(op);
    if (failure !== undefined) {
      this.#failNext.delete(op);
      return failure;
    }
    switch (op) {
      case "ping":
        return { value: { pid: 42 } };
      case "monitors":
        return { value: this.monitors };
      case "windows": {
        for (const a of this.#arriving) a.listings -= 1;
        for (const a of this.#arriving.filter((x) => x.listings <= 0)) {
          this.windows.unshift(a.window);
        }
        this.#arriving = this.#arriving.filter((x) => x.listings > 0);
        return {
          value: {
            windows: this.windows.map((w) => ({ ...w, managed: this.managed })),
            desktop: this.desktop,
            desktops: this.desktops,
            active: this.windows[0]?.id ?? 0,
            managed: this.managed,
          },
        };
      }
      case "place": {
        const w = this.window(Number(args.window));
        if (!w) return { error: "The window is gone.", code: "gone" };
        const desktop = args.desktop;
        if (typeof desktop === "number" && w.desktop !== -1 && w.desktop !== desktop) {
          if (desktop >= this.desktops) {
            if (!this.growsDesktops) {
              return {
                error: `The window manager has ${this.desktops} desktops and did not add more.`,
                code: "desktops",
              };
            }
            this.desktops = desktop + 1;
          }
          w.desktop = desktop;
          w.viewable = desktop === this.desktop;
        }
        w.states = w.states.filter(
          (s) => !s.startsWith("_NET_WM_STATE_MAXIMIZED") && s !== "_NET_WM_STATE_FULLSCREEN",
        );
        w.rect = { ...(args.rect as RawRect) };
        if (args.maximize === true) {
          w.states = [...w.states, "_NET_WM_STATE_MAXIMIZED_VERT", "_NET_WM_STATE_MAXIMIZED_HORZ"];
        }
        if (args.raise === true && w.desktop === this.desktop) {
          w.states = w.states.filter((s) => s !== "_NET_WM_STATE_HIDDEN");
          w.viewable = true;
          this.windows = [w, ...this.windows.filter((x) => x !== w)];
        }
        this.afterPlace(w);
        return { value: null };
      }
      case "focus": {
        const w = this.window(Number(args.window));
        if (!w) return { error: "The window is gone.", code: "gone" };
        if (w.desktop !== -1) this.desktop = w.desktop;
        this.windows = [w, ...this.windows.filter((x) => x !== w)];
        return { value: { focused: true } };
      }
      case "close":
        this.windows = this.windows.filter((w) => w.id !== Number(args.window));
        return { value: null };
      case "registerHotkey": {
        const id = Number(args.hotkey);
        const modifiers = Number(args.modifiers);
        const keysym = Number(args.keysym);
        if (this.missing.has(keysym)) return { error: "No such key.", code: "nokey" };
        const pair = `${modifiers}:${keysym}`;
        const mine = [...this.hotkeys.values()].some((h) => `${h.modifiers}:${h.keysym}` === pair);
        if (this.taken.has(pair) || mine) {
          return { error: "Another program already uses this hotkey.", code: "taken" };
        }
        this.hotkeys.set(id, { modifiers, keysym });
        return { value: null };
      }
      case "unregisterHotkey":
        this.hotkeys.delete(Number(args.hotkey));
        return { value: null };
      default:
        return { error: `Unknown op: ${op}`, code: "unknown_op" };
    }
  }

  press(id: number): void {
    this.helper.emit(JSON.stringify({ event: "hotkey", hotkey: id }));
  }
}
