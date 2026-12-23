import type { HelperProcess } from "@deskos/os-helper";
import {
  type ScriptedAnswer,
  ScriptedHelperProcess,
  type ScriptedStart,
} from "@deskos/os-helper/testing";
import { CMD, CONTROL } from "./keys.ts";
import type { AppInfo, RawMonitor, RawRect, RawWindow } from "./protocol.ts";

/**
 * A Mac desk for tests on every OS: it answers the helper protocol the way
 * helper.m does, from plain data. Launches make windows appear after a few
 * listings, the way apps take a moment to open.
 */

export interface FakeLaunch {
  readonly app?: string;
  readonly files?: readonly string[];
  readonly url?: string;
  readonly args?: readonly string[];
  readonly newInstance?: boolean;
}

export interface FakeFailure {
  readonly error: string;
  readonly code?: string;
  readonly native?: number;
}

let nextId = 7000;

export function rawWindow(over: Partial<RawWindow> = {}): RawWindow {
  return {
    id: nextId++,
    pid: 300,
    app: "Code",
    bundleId: "com.microsoft.VSCode",
    bundlePath: "/Applications/Visual Studio Code.app",
    policy: 0,
    layer: 0,
    alpha: 1,
    onScreen: true,
    rect: { x: 100, y: 100, width: 800, height: 600 },
    title: "Window",
    ax: true,
    minimized: false,
    subrole: "AXStandardWindow",
    ...over,
  };
}

/** A 1440x900 laptop screen at 2x: menu bar on top, Dock below. */
export const MONITOR_1: RawMonitor = {
  id: "1",
  name: "Built-in Retina Display",
  primary: true,
  bounds: { x: 0, y: 0, width: 1440, height: 900 },
  workArea: { x: 0, y: 25, width: 1440, height: 800 },
  scale: 2,
};

/** A 2560x1440 screen to the right, no Dock on it. */
export const MONITOR_2: RawMonitor = {
  id: "2",
  name: "Studio Display",
  primary: false,
  bounds: { x: 1440, y: 0, width: 2560, height: 1440 },
  workArea: { x: 1440, y: 25, width: 2560, height: 1415 },
  scale: 1,
};

export const FINDER_APP: AppInfo = {
  path: "/System/Library/CoreServices/Finder.app",
  bundleId: "com.apple.finder",
  name: "Finder",
};

export const CODE_APP: AppInfo = {
  path: "/Applications/Visual Studio Code.app",
  bundleId: "com.microsoft.VSCode",
  name: "Code",
};

/** Hides what only the Accessibility API tells, as helper.m does without access. */
function withoutAccess(w: RawWindow): RawWindow {
  const { ax: _a, minimized: _m, subrole: _s, fullscreen: _f, document: _d, ...rest } = w;
  return { ...rest, title: "" };
}

export class FakeMacDesk {
  monitors: RawMonitor[] = [MONITOR_1];
  /** Front to back. */
  windows: RawWindow[] = [];
  /** findApp answers, by lower-case name, bundle id, or path. */
  apps: Record<string, AppInfo> = {};
  browser: AppInfo | null = null;
  /** Accessibility access granted. */
  trusted = true;
  readonly requests: { op: string; args: Record<string, unknown> }[] = [];
  readonly launches: FakeLaunch[] = [];
  readonly hotkeys = new Map<number, { modifiers: number; keyCode: number; character?: string }>();
  /** `modifiers:keyCode` pairs another app holds. */
  readonly taken = new Set<string>();
  /** What a launch opens: a window that shows up after some listings, or nothing. */
  onLaunch: (launch: FakeLaunch) => { window: RawWindow; afterListings?: number } | null = () =>
    null;
  /** Runs after each placement: an app that resizes itself, say. */
  afterPlace: (w: RawWindow) => void = () => {};
  readonly processes: ScriptedHelperProcess[] = [];
  start: ScriptedStart = "ready";
  readonly #failNext = new Map<string, FakeFailure | "hang">();
  #arriving: { window: RawWindow; listings: number }[] = [];

  readonly spawn = (): HelperProcess => {
    // macOS frees a process's hotkeys when it ends.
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

  /** The next call of this op fails, or never answers. */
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
        for (const a of this.#arriving.filter((x) => x.listings <= 0))
          this.windows.unshift(a.window);
        this.#arriving = this.#arriving.filter((x) => x.listings > 0);
        return {
          value: {
            trusted: this.trusted,
            windowIds: true,
            windows: this.trusted ? this.windows : this.windows.map(withoutAccess),
          },
        };
      }
      case "access":
        return { value: { trusted: this.trusted } };
      case "findApp":
        return { value: this.apps[String(args.name).toLowerCase()] ?? null };
      case "defaultBrowser":
        return { value: this.browser };
      case "launch": {
        const launch: FakeLaunch = {
          ...(typeof args.app === "string" ? { app: args.app } : {}),
          ...(Array.isArray(args.files) ? { files: args.files as string[] } : {}),
          ...(typeof args.url === "string" ? { url: args.url } : {}),
          ...(Array.isArray(args.args) ? { args: args.args as string[] } : {}),
          ...(args.newInstance === true ? { newInstance: true } : {}),
        };
        this.launches.push(launch);
        const opened = this.onLaunch(launch);
        if (opened)
          this.#arriving.push({ window: opened.window, listings: opened.afterListings ?? 2 });
        return {
          value: {
            pid: opened?.window.pid ?? 0,
            bundleId: opened?.window.bundleId ?? "",
          },
        };
      }
      case "place": {
        if (!this.trusted) return { error: "No Accessibility access.", code: "access" };
        const w = this.window(Number(args.window));
        if (!w) return { error: "The window is gone.", code: "gone" };
        if (w.fullscreen) return { error: "The window is in full screen.", code: "fullscreen" };
        w.minimized = false;
        w.onScreen = true;
        w.rect = { ...(args.rect as RawRect) };
        this.windows = [w, ...this.windows.filter((x) => x !== w)];
        this.afterPlace(w);
        return { value: w.rect };
      }
      case "focus": {
        if (!this.trusted) return { error: "No Accessibility access.", code: "access" };
        const w = this.window(Number(args.window));
        if (!w) return { error: "The window is gone.", code: "gone" };
        return { value: { focused: true } };
      }
      case "close":
        this.windows = this.windows.filter((w) => w.id !== Number(args.window));
        return { value: null };
      case "registerHotkey": {
        const id = Number(args.hotkey);
        const modifiers = Number(args.modifiers);
        const keyCode = Number(args.keyCode);
        const pair = `${modifiers}:${keyCode}`;
        if ((modifiers & (CMD | CONTROL)) === 0) {
          return {
            error: "macOS refused the hotkey (error -9868).",
            code: "refused",
            native: -9868,
          };
        }
        const mine = [...this.hotkeys.values()].some((h) => `${h.modifiers}:${h.keyCode}` === pair);
        if (this.taken.has(pair) || mine) {
          return { error: "Another app already uses this hotkey.", code: "taken", native: -9878 };
        }
        this.hotkeys.set(id, {
          modifiers,
          keyCode,
          ...(typeof args.character === "string" ? { character: args.character } : {}),
        });
        return { value: null };
      }
      case "unregisterHotkey":
        this.hotkeys.delete(Number(args.hotkey));
        return { value: null };
      default:
        return { error: `Unknown op: ${op}`, code: "unknown_op" };
    }
  }

  /** A hotkey press, as the helper reports it. */
  press(id: number): void {
    this.helper.emit(JSON.stringify({ event: "hotkey", hotkey: id }));
  }
}
