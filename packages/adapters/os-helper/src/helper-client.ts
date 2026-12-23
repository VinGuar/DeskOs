import type { Clock, TimerHandle } from "@deskos/core";
import { encodeRequest, LineSplitter, parseMessage } from "./protocol.ts";

/**
 * One helper process and the requests in flight to it. A session starts one
 * on first use and another if it dies. How the process starts is the
 * platform's business (SpawnHelper); everything after that is the same.
 */

/** The process as the client uses it. Tests script one; each platform starts the real one. */
export interface HelperProcess {
  write(text: string): void;
  onOutput(cb: (chunk: string) => void): void;
  onErrorOutput(cb: (chunk: string) => void): void;
  /** Exactly once: the exit code, or the error that kept it from starting. */
  onExit(cb: (code: number | null, error?: Error) => void): void;
  kill(): void;
}

export type SpawnHelper = () => HelperProcess;

export type HelperEvent =
  | { readonly type: "hotkey"; readonly hotkey: number }
  | { readonly type: "displays" };

export class HelperError extends Error {
  readonly code: string | undefined;
  /** The OS's error number, when the helper had one. */
  readonly native: number | undefined;

  constructor(message: string, code?: string, native?: number) {
    super(message);
    this.name = "HelperError";
    this.code = code;
    this.native = native;
  }
}

/** The first non-blank line of a process's output, cut to a readable length. */
export function firstLine(text: string): string {
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return (line ?? "").slice(0, 300);
}

/** Why a helper that never got ready stopped, in the words the owner sees. */
export type StartFailure = (code: number | null, stderr: string, error?: Error) => string;

export function defaultStartFailure(name: string): StartFailure {
  return (_code, stderr, error) => {
    const detail = firstLine(stderr) || (error ? error.message : "");
    return detail
      ? `The ${name} stopped while starting: ${detail}`
      : `The ${name} stopped while starting.`;
  };
}

interface Pending {
  readonly op: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: TimerHandle;
}

export interface HelperClientOptions {
  /** How messages name the helper: "Windows helper", "mac helper". */
  name: string;
  spawn: SpawnHelper;
  clock: Clock;
  readyTimeoutMs: number;
  onEvent: (event: HelperEvent) => void;
  /** After a helper that had started stops, for any reason. */
  onExit: () => void;
  /** Default: the first line the helper printed. */
  startFailure?: StartFailure;
}

export class HelperClient {
  /** Settles once: the helper is ready, or it never will be. */
  readonly ready: Promise<void>;
  readonly #clock: Clock;
  readonly #opts: HelperClientOptions;
  readonly #startFailure: StartFailure;
  readonly #pending = new Map<number, Pending>();
  readonly #lines = new LineSplitter();
  #process: HelperProcess | null = null;
  #nextId = 1;
  #started = false;
  #alive = true;
  #stderr = "";
  #readyTimer: TimerHandle | null = null;
  #resolveReady: () => void = () => {};
  #rejectReady: (err: Error) => void = () => {};

  constructor(opts: HelperClientOptions) {
    this.#opts = opts;
    this.#clock = opts.clock;
    this.#startFailure = opts.startFailure ?? defaultStartFailure(opts.name);
    this.ready = new Promise<void>((resolve, reject) => {
      this.#resolveReady = resolve;
      this.#rejectReady = reject;
    });
    // Callers that only close a starting helper never look at why it stopped.
    this.ready.catch(() => {});
    this.#readyTimer = this.#clock.setTimeout(() => {
      this.#readyTimer = null;
      const seconds = Math.round(opts.readyTimeoutMs / 1000);
      this.#rejectReady(
        new HelperError(`The ${opts.name} did not start within ${seconds} seconds.`, "start"),
      );
      this.close();
    }, opts.readyTimeoutMs);
    let proc: HelperProcess;
    try {
      proc = opts.spawn();
    } catch (err) {
      this.#exited(null, err instanceof Error ? err : new Error(String(err)));
      return;
    }
    this.#process = proc;
    proc.onOutput((chunk) => {
      for (const line of this.#lines.push(chunk)) this.#line(line);
    });
    proc.onErrorOutput((chunk) => {
      if (this.#stderr.length < 8192) this.#stderr += chunk;
    });
    proc.onExit((code, error) => this.#exited(code, error));
  }

  get alive(): boolean {
    return this.#alive;
  }

  /** Resolves with the reply's value; rejects with a HelperError. */
  request(
    op: string,
    args: Readonly<Record<string, unknown>> = {},
    timeoutMs = 15_000,
  ): Promise<unknown> {
    const proc = this.#process;
    const name = this.#opts.name;
    if (!this.#alive || !this.#started || proc === null) {
      return Promise.reject(new HelperError(`The ${name} is not running.`, "stopped"));
    }
    const id = this.#nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = this.#clock.setTimeout(() => {
        this.#pending.delete(id);
        reject(new HelperError(`The ${name} did not answer in time (${op}).`, "timeout"));
        // Stuck on something (a hung window, a busy app): the next call starts a fresh one.
        this.close();
      }, timeoutMs);
      this.#pending.set(id, { op, resolve, reject, timer });
      proc.write(encodeRequest(id, op, args));
    });
  }

  /** Stops the helper. Safe at any time, more than once. */
  close(): void {
    if (!this.#alive) return;
    this.#process?.kill();
  }

  #line(line: string): void {
    const message = parseMessage(line);
    if (message === null) return;
    switch (message.type) {
      case "ready":
        if (this.#started) return;
        this.#started = true;
        this.#readyTimer?.cancel();
        this.#readyTimer = null;
        this.#resolveReady();
        return;
      case "hotkey":
        this.#opts.onEvent({ type: "hotkey", hotkey: message.hotkey });
        return;
      case "displays":
        this.#opts.onEvent({ type: "displays" });
        return;
      case "reply": {
        const pending = this.#pending.get(message.id);
        if (!pending) return;
        this.#pending.delete(message.id);
        pending.timer.cancel();
        if (message.ok) pending.resolve(message.value);
        else pending.reject(new HelperError(message.error, message.code, message.native));
        return;
      }
    }
  }

  #exited(code: number | null, error?: Error): void {
    if (!this.#alive) return;
    this.#alive = false;
    this.#readyTimer?.cancel();
    this.#readyTimer = null;
    for (const p of this.#pending.values()) {
      p.timer.cancel();
      p.reject(new HelperError(`The ${this.#opts.name} stopped (${p.op}).`, "stopped"));
    }
    this.#pending.clear();
    if (!this.#started) {
      this.#rejectReady(new HelperError(this.#startFailure(code, this.#stderr, error), "start"));
      return;
    }
    this.#opts.onExit();
  }
}
