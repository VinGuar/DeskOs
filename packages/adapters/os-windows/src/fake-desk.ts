import type { HelperProcess } from "./helper-client.ts";
import type { DefaultBrowser, RawApp, RawMonitor, RawRect, RawWindow } from "./protocol.ts";

/**
 * A Windows desk for tests on every OS: it answers the helper protocol the
 * way helper.cs does, from plain data. Launches make windows appear after a
 * few listings, the way apps take a moment to open.
 */

export interface FakeLaunch {
  readonly file: string;
  readonly params: string;
  readonly cwd?: string;
}

export interface FakeFailure {
  readonly error: string;
  readonly code?: string;
  readonly win32?: number;
}

export type StartMode = "ready" | "constrained" | "crash" | "silent";

let nextHwnd = 5000;

export function rawWindow(over: Partial<RawWindow> = {}): RawWindow {
  return {
    hwnd: nextHwnd++,
    title: "Window",
    className: "AppWindow",
    style: 0x14cf0000,
    exStyle: 0x100,
    owned: false,
    cloaked: false,
    minimized: false,
    maximized: false,
    pid: 100,
    process: "app",
    exe: "C:\\Apps\\app.exe",
    rect: { x: 100, y: 100, width: 800, height: 600 },
    monitor: "\\\\.\\DISPLAY1",
    ...over,
  };
}

export const MONITOR_1: RawMonitor = {
  id: "\\\\.\\DISPLAY1",
  primary: true,
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  workArea: { x: 0, y: 0, width: 1920, height: 1040 },
  dpi: 96,
};

export const MONITOR_2: RawMonitor = {
  id: "\\\\.\\DISPLAY2",
  primary: false,
  bounds: { x: 1920, y: 0, width: 2560, height: 1440 },
  workArea: { x: 1920, y: 0, width: 2560, height: 1400 },
  dpi: 144,
};

class FakeHelperProcess implements HelperProcess {
  readonly #desk: FakeWindowsDesk;
  #out: (chunk: string) => void = () => {};
  #err: (chunk: string) => void = () => {};
  #exit: (code: number | null, error?: Error) => void = () => {};
  #alive = true;

  constructor(desk: FakeWindowsDesk, mode: StartMode) {
    this.#desk = desk;
    queueMicrotask(() => {
      if (mode === "ready")
        this.#out(`${JSON.stringify({ event: "ready", protocol: 1, pid: 42 })}\n`);
      else if (mode === "constrained") this.exit(3);
      else if (mode === "crash") {
        this.#err(
          "Add-Type : Cannot add type. Compilation errors occurred.\r\nAt line:9 char:1\r\n",
        );
        this.exit(1);
      }
    });
  }

  get alive(): boolean {
    return this.#alive;
  }

  write(text: string): void {
    if (!this.#alive) return;
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      const request = JSON.parse(line) as { id: number; op: string } & Record<string, unknown>;
      const { id, op, ...args } = request;
      const reply = this.#desk.answer(op, args);
      queueMicrotask(() => {
        if (!this.#alive || reply === "hang") return;
        this.#out(
          `${JSON.stringify("error" in reply ? { id, ok: false, ...reply } : { id, ok: true, value: reply.value })}\n`,
        );
      });
    }
  }

  onOutput(cb: (chunk: string) => void): void {
    this.#out = cb;
  }

  onErrorOutput(cb: (chunk: string) => void): void {
    this.#err = cb;
  }

  onExit(cb: (code: number | null, error?: Error) => void): void {
    this.#exit = cb;
  }

  kill(): void {
    this.exit(1);
  }

  /** Lines the helper writes on its own: noise, events. */
  emit(line: string): void {
    if (this.#alive) this.#out(`${line}\n`);
  }

  exit(code: number | null): void {
    if (!this.#alive) return;
    this.#alive = false;
    // Windows frees a process's hotkeys when it ends.
    this.#desk.hotkeys.clear();
    queueMicrotask(() => this.#exit(code));
  }
}

export class FakeWindowsDesk {
  monitors: RawMonitor[] = [MONITOR_1];
  /** Front to back. */
  windows: RawWindow[] = [];
  apps: RawApp[] = [];
  /** findExe answers, by lower-case name. */
  exes: Record<string, string> = {};
  browser: DefaultBrowser = { progId: null, command: null };
  readonly requests: { op: string; args: Record<string, unknown> }[] = [];
  readonly launches: FakeLaunch[] = [];
  readonly hotkeys = new Map<number, { modifiers: number; vk: number }>();
  readonly toasts: Record<string, unknown>[] = [];
  /** `modifiers:vk` pairs another app holds. */
  readonly taken = new Set<string>();
  /** What a launch opens: a window that shows up after some listings, or nothing. */
  onLaunch: (launch: FakeLaunch) => { window: RawWindow; afterListings?: number } | null = () =>
    null;
  /** Runs after each placement: an app that resizes itself, say. */
  afterPlace: (w: RawWindow) => void = () => {};
  readonly processes: FakeHelperProcess[] = [];
  startMode: StartMode = "ready";
  readonly #failNext = new Map<string, FakeFailure | "hang">();
  #arriving: { window: RawWindow; listings: number }[] = [];

  readonly spawn = (): HelperProcess => {
    const p = new FakeHelperProcess(this, this.startMode);
    this.processes.push(p);
    return p;
  };

  get helper(): FakeHelperProcess {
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

  window(hwnd: number): RawWindow | undefined {
    return this.windows.find((w) => w.hwnd === hwnd);
  }

  answer(op: string, args: Record<string, unknown>): { value: unknown } | FakeFailure | "hang" {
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
        const folders = args.folders === true;
        return {
          value: this.windows.map((w) => {
            if (folders || w.folder === undefined) return w;
            const { folder: _, ...rest } = w;
            return rest;
          }),
        };
      }
      case "apps":
        return { value: this.apps };
      case "findExe":
        return { value: this.exes[String(args.name).toLowerCase()] ?? null };
      case "defaultBrowser":
        return { value: this.browser };
      case "launch": {
        const launch: FakeLaunch = {
          file: String(args.file),
          params: String(args.params ?? ""),
          ...(typeof args.cwd === "string" ? { cwd: args.cwd } : {}),
        };
        this.launches.push(launch);
        const opened = this.onLaunch(launch);
        if (opened)
          this.#arriving.push({ window: opened.window, listings: opened.afterListings ?? 2 });
        return { value: { pid: opened?.window.pid ?? 0 } };
      }
      case "place": {
        const w = this.window(Number(args.hwnd));
        if (!w) return { error: "The window closed.", code: "gone" };
        const rect = args.rect as RawRect;
        w.minimized = false;
        w.maximized = args.maximize === true;
        w.rect = { ...rect };
        this.windows = [w, ...this.windows.filter((x) => x !== w)];
        this.afterPlace(w);
        return { value: w.rect };
      }
      case "focus": {
        const w = this.window(Number(args.hwnd));
        if (!w) return { error: "The window closed.", code: "gone" };
        return { value: { focused: true } };
      }
      case "close":
        this.windows = this.windows.filter((w) => w.hwnd !== Number(args.hwnd));
        return { value: null };
      case "registerHotkey": {
        const id = Number(args.hotkey);
        const pair = `${Number(args.modifiers)}:${Number(args.vk)}`;
        const mine = [...this.hotkeys.values()].some((h) => `${h.modifiers}:${h.vk}` === pair);
        if (this.taken.has(pair) || mine) {
          return { error: "Windows or another app already uses this hotkey.", code: "taken" };
        }
        this.hotkeys.set(id, { modifiers: Number(args.modifiers), vk: Number(args.vk) });
        return { value: null };
      }
      case "unregisterHotkey":
        this.hotkeys.delete(Number(args.hotkey));
        return { value: null };
      case "notify":
        this.toasts.push(args);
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
