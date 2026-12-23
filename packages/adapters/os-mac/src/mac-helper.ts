import { type ChildProcess, spawn } from "node:child_process";
import { firstLine, HelperError, type HelperProcess } from "@deskos/os-helper";
import { prepareHelper } from "./compile.ts";

/**
 * Starts the Mac helper. Building it can take seconds the first time, so
 * the client gets a process at once and its writes wait for the real one.
 */
export class MacHelperProcess implements HelperProcess {
  #child: ChildProcess | null = null;
  #waiting: string[] = [];
  #done = false;
  #out: (chunk: string) => void = () => {};
  #err: (chunk: string) => void = () => {};
  #exit: (code: number | null, error?: Error) => void = () => {};

  readonly #args: readonly string[];

  /** `args` are for tests, which run another program in its place. */
  constructor(binary: Promise<string>, args: readonly string[] = []) {
    this.#args = args;
    binary.then(
      (file) => this.#start(file),
      (err: unknown) => this.#finish(null, err instanceof Error ? err : new Error(String(err))),
    );
  }

  write(text: string): void {
    if (this.#done) return;
    const child = this.#child;
    if (child === null) this.#waiting.push(text);
    else if (child.stdin?.writable) child.stdin.write(text);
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
    if (this.#child !== null) this.#child.kill();
    // Still building: stop waiting for it.
    else this.#finish(null);
  }

  #start(file: string): void {
    if (this.#done) return;
    let child: ChildProcess;
    try {
      child = spawn(file, [...this.#args], { stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      this.#finish(null, err instanceof Error ? err : new Error(String(err)));
      return;
    }
    this.#child = child;
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.#out(chunk));
    child.stderr?.on("data", (chunk: string) => this.#err(chunk));
    // A helper that died mid-write must not take the daemon down with EPIPE.
    child.stdin?.on("error", () => {});
    child.once("exit", (code) => this.#finish(code));
    child.once("error", (err) => this.#finish(null, err));
    // The daemon's own work keeps Node running; the helper alone never does.
    child.unref();
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      (stream as unknown as { unref?: () => void } | null)?.unref?.();
    }
    for (const text of this.#waiting) child.stdin?.write(text);
    this.#waiting = [];
  }

  #finish(code: number | null, error?: Error): void {
    if (this.#done) return;
    this.#done = true;
    this.#waiting = [];
    this.#exit(code, error);
  }
}

export function spawnMacHelper(configDir: string): HelperProcess {
  return new MacHelperProcess(prepareHelper({ configDir }));
}

export function macStartFailure(code: number | null, stderr: string, error?: Error): string {
  if (error instanceof HelperError && (error.code === "tools" || error.code === "compile")) {
    return error.message;
  }
  const detail = firstLine(stderr) || (error ? error.message : "");
  if (/WindowServer|window server/i.test(detail)) {
    return "The Mac helper could not reach the screen. DeskOS arranges windows only when it runs in your logged-in session, not over SSH.";
  }
  return detail
    ? `The Mac helper stopped while starting: ${detail}`
    : `The Mac helper stopped while starting${code === null ? "" : ` (exit ${code})`}.`;
}
