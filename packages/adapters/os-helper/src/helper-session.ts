import {
  type Clock,
  type Disposable,
  failed,
  type Hotkey,
  type Monitor,
  type OsResult,
  ok,
  parseHotkey,
  type TimerHandle,
} from "@deskos/core";
import { z } from "zod";
import {
  HelperClient,
  HelperError,
  type HelperEvent,
  type SpawnHelper,
  type StartFailure,
} from "./helper-client.ts";

/**
 * What every helper-driven desk adapter needs around its helper: start it
 * on first use, start it again when it dies (hotkeys need it even when
 * nothing calls), bind the hotkeys again after a restart, pass display
 * changes on (debounced), and run modes one at a time. The adapter keeps
 * the platform's decisions; this keeps the process.
 */

/** How a platform names and registers hotkeys. */
export interface HotkeyCodec {
  /**
   * The helper's registerHotkey arguments for this hotkey, besides its id.
   * Throws, with the reason, for a key the platform does not have.
   */
  args(hotkey: Hotkey): Readonly<Record<string, unknown>>;
  /** The combo as the platform names its keys: Win+L, Cmd+Option+1. */
  label(combo: string): string;
  /** Why the helper refused it, in the owner's words. */
  failure(err: unknown, label: string): string;
}

export interface SessionTiming {
  /** Helper start, compiling included. */
  readyMs: number;
  requestMs: number;
  /** Display changes come in bursts. */
  displaysDebounceMs: number;
}

export interface HelperSessionOptions {
  /** How messages name the helper: "Windows helper", "mac helper". */
  name: string;
  spawn: SpawnHelper;
  clock: Clock;
  timing: SessionTiming;
  hotkeys: HotkeyCodec;
  /** Asked after display changes, for the onMonitorsChanged listeners. */
  monitors: () => Promise<OsResult<Monitor[]>>;
  /** Trouble with no caller to tell: a helper that stopped, a hotkey lost on restart. */
  onError: (err: unknown) => void;
  startFailure?: StartFailure;
}

interface Binding {
  readonly id: number;
  readonly combo: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly callback: () => void;
}

export function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function codeOf(err: unknown): string | undefined {
  return err instanceof HelperError ? err.code : undefined;
}

export function nativeOf(err: unknown): number | undefined {
  return err instanceof HelperError ? err.native : undefined;
}

export class HelperSession {
  readonly #opts: HelperSessionOptions;
  readonly #clock: Clock;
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
  #queue: Promise<unknown> = Promise.resolve();

  constructor(opts: HelperSessionOptions) {
    this.#opts = opts;
    this.#clock = opts.clock;
  }

  /** Calls the helper, starting it if needed, and checks the answer's shape. */
  async call<T>(
    op: string,
    args: Readonly<Record<string, unknown>>,
    schema: z.ZodType<T>,
    timeoutMs = this.#opts.timing.requestMs,
  ): Promise<T> {
    const helper = await this.#ready();
    const value = await helper.request(op, args, timeoutMs);
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      throw new HelperError(
        `The ${this.#opts.name} gave an unexpected answer (${op}).`,
        "bad_reply",
      );
    }
    return parsed.data;
  }

  /** One at a time, in order: launches running side by side cannot tell their windows apart. */
  serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn);
    this.#queue = run.catch(() => {});
    return run;
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => this.#clock.setTimeout(resolve, ms));
  }

  async registerHotkey(combo: string, callback: () => void): Promise<OsResult<Disposable>> {
    const codec = this.#opts.hotkeys;
    let canonical: string;
    let args: Readonly<Record<string, unknown>>;
    try {
      const hotkey = parseHotkey(combo);
      canonical = hotkey.combo;
      args = codec.args(hotkey);
    } catch (err) {
      return failed(messageOf(err));
    }
    const label = codec.label(canonical);
    if (this.#bindings.has(canonical) || this.#registering.has(canonical)) {
      return failed(`${label} is already registered`);
    }
    const id = this.#nextHotkey++;
    this.#registering.add(canonical);
    try {
      await this.call("registerHotkey", { ...args, hotkey: id }, z.null());
    } catch (err) {
      return failed(codec.failure(err, label));
    } finally {
      this.#registering.delete(canonical);
    }
    const binding: Binding = { id, combo: canonical, args, callback };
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

  onMonitorsChanged(callback: (monitors: Monitor[]) => void): Disposable {
    if (this.#closed) return { dispose: () => {} };
    this.#monitorListeners.add(callback);
    // Display changes arrive through the helper, so it has to run.
    this.#start().ready.catch((err: unknown) => this.#opts.onError(err));
    let disposed = false;
    return {
      dispose: () => {
        if (disposed) return;
        disposed = true;
        this.#monitorListeners.delete(callback);
      },
    };
  }

  /** Stops the helper; hotkeys go with it. The session is done after this. */
  close(): void {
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

  #start(): HelperClient {
    if (this.#helper?.alive) return this.#helper;
    const helper = new HelperClient({
      name: this.#opts.name,
      spawn: this.#opts.spawn,
      clock: this.#clock,
      readyTimeoutMs: this.#opts.timing.readyMs,
      onEvent: (event) => this.#event(event),
      onExit: () => this.#lost(helper),
      ...(this.#opts.startFailure ? { startFailure: this.#opts.startFailure } : {}),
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

  /** After a restart: the hotkeys the last helper held. */
  async #rebind(helper: HelperClient): Promise<void> {
    this.#upSince = this.#clock.now();
    for (const b of this.#bindings.values()) {
      try {
        await helper.request("registerHotkey", { ...b.args, hotkey: b.id });
      } catch (err) {
        this.#opts.onError(
          new Error(
            `Hotkey ${b.combo} was lost when the ${this.#opts.name} restarted: ${messageOf(err)}`,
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
    this.#opts.onError(
      new Error(`The ${this.#opts.name} stopped; starting it again for the hotkeys.`),
    );
    this.#restartTimer?.cancel();
    this.#restartTimer = this.#clock.setTimeout(() => {
      this.#restartTimer = null;
      if (!this.#closed) this.#start().ready.catch((err: unknown) => this.#opts.onError(err));
    }, delay);
  }

  #event(event: HelperEvent): void {
    if (event.type === "hotkey") {
      for (const b of this.#bindings.values()) {
        if (b.id !== event.hotkey) continue;
        try {
          b.callback();
        } catch (err) {
          this.#opts.onError(err);
        }
      }
      return;
    }
    this.#displaysTimer?.cancel();
    this.#displaysTimer = this.#clock.setTimeout(() => {
      this.#displaysTimer = null;
      this.#announceMonitors().catch((err: unknown) => this.#opts.onError(err));
    }, this.#opts.timing.displaysDebounceMs);
  }

  async #announceMonitors(): Promise<void> {
    if (this.#monitorListeners.size === 0) return;
    const monitors = await this.#opts.monitors();
    if (!monitors.ok) return;
    for (const listener of [...this.#monitorListeners]) {
      try {
        listener(monitors.value);
      } catch (err) {
        this.#opts.onError(err);
      }
    }
  }
}
