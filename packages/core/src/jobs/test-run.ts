import { type Clock, systemClock } from "../clock.ts";
import { resolveCommand } from "../util/resolve-command.ts";
import { runProcess } from "../util/run-process.ts";

/** Default limit for one post-run test command. */
export const DEFAULT_TEST_TIMEOUT_MS = 10 * 60 * 1000;
/** Output kept per stream, from the end (where test runners print their summary). */
export const TEST_OUTPUT_BYTES = 256 * 1024;

export const TEST_OUTCOMES = ["passed", "failed", "timed_out", "error"] as const;
export type TestOutcome = (typeof TEST_OUTCOMES)[number];

export interface TestRunResult {
  command: string[];
  /** `error`: the program could not be started (not found, refused argument). */
  outcome: TestOutcome;
  exit_code: number | null;
  duration_ms: number;
  stdout: string;
  stderr: string;
  /** Output was longer than the cap; only its end was kept. */
  truncated: boolean;
  error?: string;
  /** Stopped by the caller's signal (cancel, kill switch). */
  aborted: boolean;
}

export interface RunTestsOptions {
  cwd: string;
  env: Readonly<Record<string, string>>;
  timeoutMs?: number;
  signal?: AbortSignal;
  clock?: Clock;
  maxOutputBytes?: number;
}

/**
 * Runs a job's test command in its sandbox after the agent finishes (F1
 * review screen). Never throws: a program that cannot start is an `error`
 * result. Design: DECISIONS.md "Post-run tests (M2-T05)".
 */
export async function runTests(
  argv: readonly string[],
  opts: RunTestsOptions,
): Promise<TestRunResult> {
  const clock = opts.clock ?? systemClock;
  const started = clock.now();
  const command = [...argv];
  const base = { command, stdout: "", stderr: "", truncated: false, aborted: false };
  const [program, ...args] = command;
  if (program === undefined) {
    return { ...base, outcome: "error", exit_code: null, duration_ms: 0, error: "empty command" };
  }
  try {
    const resolved = resolveCommand(program, args, { cwd: opts.cwd, env: opts.env });
    const r = await runProcess(resolved.command, resolved.args, {
      cwd: opts.cwd,
      env: opts.env,
      timeoutMs: opts.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS,
      maxOutputBytes: opts.maxOutputBytes ?? TEST_OUTPUT_BYTES,
      keep: "tail",
      clock,
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    return {
      command,
      outcome: r.timedOut ? "timed_out" : r.code === 0 ? "passed" : "failed",
      exit_code: r.code,
      duration_ms: clock.now() - started,
      stdout: r.stdout,
      stderr: r.stderr,
      truncated: r.truncated,
      aborted: r.aborted,
    };
  } catch (err) {
    return {
      ...base,
      outcome: "error",
      exit_code: null,
      duration_ms: clock.now() - started,
      error: err instanceof Error ? err.message : String(err),
      aborted: opts.signal?.aborted ?? false,
    };
  }
}
