import os from "node:os";
import { type Clock, type RunProcessResult, runProcess, systemClock } from "@deskos/core";

export interface GitOptions {
  /** The git executable. Default `git` from PATH. */
  git?: string;
  clock?: Clock;
  /** Per git command. Default 2 minutes (large checkouts). */
  timeoutMs?: number;
  /** Added to this process's environment for every git call (tests: a hermetic config). */
  env?: Readonly<Record<string, string>>;
}

export interface GitCall {
  signal?: AbortSignal | undefined;
  maxOutputBytes?: number | undefined;
  timeoutMs?: number | undefined;
  env?: Readonly<Record<string, string>> | undefined;
}

export type GitExec = (
  args: readonly string[],
  cwd: string,
  call?: GitCall,
) => Promise<RunProcessResult>;

export class GitError extends Error {
  readonly args: readonly string[];
  readonly stderr: string;
  constructor(args: readonly string[], result: RunProcessResult | null, detail?: string) {
    const stderr = result?.stderr.trim() ?? "";
    super(`git ${args.join(" ")} failed: ${detail ?? (stderr || `exit ${result?.code}`)}`);
    this.name = "GitError";
    this.args = args;
    this.stderr = stderr;
  }
}

/** How DeskOS runs git, everywhere. Does not throw for a non-zero exit. */
export function gitRunner(opts: GitOptions = {}): GitExec {
  const clock = opts.clock ?? systemClock;
  return (args, cwd, call = {}) =>
    // core.longpaths: deep trees on Windows. No pager, no prompts, no color. No hooks: a
    // hooks path can point into files the agent wrote, and DeskOS's own steps need none.
    runProcess(
      opts.git ?? "git",
      [
        "-c",
        "core.longpaths=true",
        "-c",
        "color.ui=false",
        "-c",
        `core.hooksPath=${os.devNull}`,
        ...args,
      ],
      {
        cwd,
        env: {
          ...process.env,
          ...opts.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_PAGER: "cat",
          LC_ALL: "C",
          ...call.env,
        },
        timeoutMs: call.timeoutMs ?? opts.timeoutMs ?? 120_000,
        maxOutputBytes: call.maxOutputBytes ?? 16 * 1024 * 1024,
        clock,
        ...(call.signal ? { signal: call.signal } : {}),
      },
    );
}
