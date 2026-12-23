import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Clock, TimerHandle } from "@deskos/core";
import { encodeRequest, LineSplitter, parseMessage } from "./protocol.ts";

/**
 * One helper process (helper.ps1 and helper.cs) and the requests in flight
 * to it. The adapter starts one on first use and another if it dies.
 */

/** The process as the client uses it. Tests script one; spawnPowerShellHelper starts the real one. */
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
  readonly win32: number | undefined;

  constructor(message: string, code?: string, win32?: number) {
    super(message);
    this.name = "HelperError";
    this.code = code;
    this.win32 = win32;
  }
}

/** The bootstrap's exit code when PowerShell runs in Constrained Language mode. */
export const CONSTRAINED_EXIT = 3;

/**
 * Reads helper.ps1 from line 1 of stdin and runs it with the same reader,
 * which reads helper.cs from line 2. Passed with -Command, which execution
 * policy does not govern; no script file is ever written.
 */
export const BOOTSTRAP = [
  "$ErrorActionPreference='Stop'",
  "if($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage'){exit 3}",
  "$r=New-Object IO.StreamReader([Console]::OpenStandardInput(),(New-Object Text.UTF8Encoding $false))",
  "& ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($r.ReadLine())))) $r",
].join(";");

/** Windows PowerShell 5.1 from the Windows folder, never whatever PATH finds first. */
export function powershellPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const root = env.SystemRoot ?? env.windir ?? "C:\\Windows";
  return path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

function sourceLine(file: string): string {
  const text = readFileSync(new URL(`./helper/${file}`, import.meta.url), "utf8").replace(
    /^\uFEFF/,
    "",
  );
  return Buffer.from(text, "utf8").toString("base64");
}

export function spawnPowerShellHelper(): HelperProcess {
  const child = spawn(
    powershellPath(),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", BOOTSTRAP],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
  );
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  // A helper that died mid-write must not take the daemon down with EPIPE.
  child.stdin.on("error", () => {});
  // The daemon's own work keeps Node running; the helper alone never does.
  child.unref();
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    (stream as unknown as { unref?: () => void }).unref?.();
  }
  child.stdin.write(`${sourceLine("helper.ps1")}\n${sourceLine("helper.cs")}\n`);
  let exited = false;
  return {
    write: (text) => {
      if (child.stdin.writable) child.stdin.write(text);
    },
    onOutput: (cb) => child.stdout.on("data", cb),
    onErrorOutput: (cb) => child.stderr.on("data", cb),
    onExit: (cb) => {
      const once = (code: number | null, error?: Error) => {
        if (exited) return;
        exited = true;
        cb(code, error);
      };
      child.once("exit", (code) => once(code));
      child.once("error", (err) => once(null, err));
    },
    kill: () => {
      child.kill();
    },
  };
}

function firstLine(text: string): string {
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return (line ?? "").slice(0, 300);
}

export function startFailure(code: number | null, stderr: string, error?: Error): string {
  if (error && (error as NodeJS.ErrnoException).code === "ENOENT") {
    return "Windows PowerShell was not found, so DeskOS cannot control windows on this computer.";
  }
  if (code === CONSTRAINED_EXIT) {
    return "PowerShell is locked to Constrained Language mode on this computer (an IT policy), so DeskOS cannot control windows here.";
  }
  const detail = firstLine(stderr) || (error ? error.message : "");
  return detail
    ? `The Windows helper stopped while starting: ${detail}`
    : "The Windows helper stopped while starting.";
}

interface Pending {
  readonly op: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: TimerHandle;
}

export interface HelperClientOptions {
  spawn: SpawnHelper;
  clock: Clock;
  readyTimeoutMs: number;
  onEvent: (event: HelperEvent) => void;
  /** After a helper that had started stops, for any reason. */
  onExit: () => void;
}

export class HelperClient {
  /** Settles once: the helper is ready, or it never will be. */
  readonly ready: Promise<void>;
  readonly #clock: Clock;
  readonly #opts: HelperClientOptions;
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
        new HelperError(`The Windows helper did not start within ${seconds} seconds.`, "start"),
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
    if (!this.#alive || !this.#started || proc === null) {
      return Promise.reject(new HelperError("The Windows helper is not running.", "stopped"));
    }
    const id = this.#nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = this.#clock.setTimeout(() => {
        this.#pending.delete(id);
        reject(new HelperError(`The Windows helper did not answer in time (${op}).`, "timeout"));
        // Stuck on something (a hung window, a busy shell): the next call starts a fresh one.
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
        else pending.reject(new HelperError(message.error, message.code, message.win32));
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
      p.reject(new HelperError(`The Windows helper stopped (${p.op}).`, "stopped"));
    }
    this.#pending.clear();
    if (!this.#started) {
      this.#rejectReady(new HelperError(startFailure(code, this.#stderr, error), "start"));
      return;
    }
    this.#opts.onExit();
  }
}
