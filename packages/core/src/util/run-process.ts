import { spawn } from "node:child_process";
import { type Clock, systemClock } from "../clock.ts";

export interface RunProcessOptions {
  cwd?: string;
  /** Replaces the environment when given. Default: inherit. */
  env?: NodeJS.ProcessEnv;
  /** Written to stdin, then stdin is closed. */
  input?: string;
  /** Kill the process after this long. Default 60 s. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Per stream. Output beyond it is dropped and `truncated` set. Default 1 MB. */
  maxOutputBytes?: number;
  /** Which end of an over-long stream to keep. Default `head`. */
  keep?: "head" | "tail";
  /** Windows: pass arguments as written, unquoted. Only for the `cmd.exe` route in `resolveCommand`. */
  windowsVerbatimArguments?: boolean;
  clock?: Clock;
}

export interface RunProcessResult {
  /** Exit code, or null when killed by a signal. */
  code: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  aborted: boolean;
}

/** The process could not be started at all (missing executable, bad cwd). */
export class SpawnError extends Error {
  readonly command: string;
  constructor(command: string, cause: unknown) {
    super(`could not start ${command}: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "SpawnError";
    this.command = command;
  }
}

/**
 * Runs a program with an argument array (never through a shell, CLAUDE.md
 * rule), capturing output with a cap. Resolves with the exit code; it does
 * not throw for a non-zero exit. Kills the child on timeout or abort.
 */
export function runProcess(
  command: string,
  args: readonly string[],
  opts: RunProcessOptions = {},
): Promise<RunProcessResult> {
  const clock = opts.clock ?? systemClock;
  const cap = opts.maxOutputBytes ?? 1024 * 1024;
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, [...args], {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        shell: false,
        windowsHide: true,
        ...(opts.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      reject(new SpawnError(command, err));
      return;
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const tail = opts.keep === "tail";
    const collect = (chunks: Buffer[], size: number, chunk: Buffer): number => {
      if (tail) return keepTail(chunks, size + chunk.length, chunk);
      const room = cap - size;
      if (room <= 0) {
        truncated = true;
        return size;
      }
      if (chunk.length > room) {
        truncated = true;
        chunks.push(chunk.subarray(0, room));
        return cap;
      }
      chunks.push(chunk);
      return size + chunk.length;
    };
    const keepTail = (chunks: Buffer[], total: number, chunk: Buffer): number => {
      chunks.push(chunk);
      let size = total;
      while (size > cap) {
        truncated = true;
        const first = chunks[0] as Buffer;
        const over = size - cap;
        if (first.length <= over) {
          chunks.shift();
          size -= first.length;
        } else {
          chunks[0] = first.subarray(over);
          size -= over;
        }
      }
      return size;
    };
    child.stdout?.on("data", (c: Buffer) => {
      outBytes = collect(out, outBytes, c);
    });
    child.stderr?.on("data", (c: Buffer) => {
      errBytes = collect(err, errBytes, c);
    });
    const kill = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    };
    const timer = clock.setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs ?? 60_000);
    const onAbort = () => {
      aborted = true;
      kill();
    };
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });
    const finish = () => {
      timer.cancel();
      opts.signal?.removeEventListener("abort", onAbort);
    };
    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      finish();
      reject(new SpawnError(command, e));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      finish();
      resolve({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        truncated,
        timedOut,
        aborted,
      });
    });
    child.stdin?.on("error", () => {
      // The child may exit before reading its input; that is not our error.
    });
    child.stdin?.end(opts.input ?? "");
  });
}
