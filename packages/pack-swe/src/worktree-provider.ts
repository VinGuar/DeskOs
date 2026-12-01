import { existsSync } from "node:fs";
import path from "node:path";
import {
  type ChangedFile,
  type ChangeStatus,
  type Clock,
  isInsideRoots,
  type RunProcessResult,
  runProcess,
  type Sandbox,
  type SandboxDiff,
  type SandboxProvider,
  SandboxScopeError,
  type SandboxSpec,
  sandboxDirName,
  systemClock,
} from "@deskos/core";

/** Branches DeskOS creates and is allowed to delete. Nothing else is touched. */
export const BRANCH_PREFIX = "deskos/";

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

export interface WorktreeProviderOptions {
  /** The git executable. Default `git` from PATH. */
  git?: string;
  clock?: Clock;
  /** Per git command. Default 2 minutes (large checkouts). */
  timeoutMs?: number;
}

/**
 * One git worktree on a new `deskos/<id>` branch per job. Design:
 * DECISIONS.md "Sandbox providers and pack-swe skeleton (M2-T01)".
 */
export class WorktreeSandboxProvider implements SandboxProvider {
  readonly label = "Git worktree";
  readonly #git: string;
  readonly #clock: Clock;
  readonly #timeoutMs: number;

  constructor(opts: WorktreeProviderOptions = {}) {
    this.#git = opts.git ?? "git";
    this.#clock = opts.clock ?? systemClock;
    this.#timeoutMs = opts.timeoutMs ?? 120_000;
  }

  async create(spec: SandboxSpec, signal: AbortSignal): Promise<Sandbox> {
    signal.throwIfAborted();
    const target = spec.target;
    if (!target || !path.isAbsolute(target)) {
      throw new Error("a git worktree job needs an absolute repository path as its target");
    }
    if (!path.isAbsolute(spec.root)) throw new Error("sandbox root must be absolute");
    if (!isInsideRoots(target, spec.allowedRoots)) throw new SandboxScopeError(target);
    const top = (await this.#run(["rev-parse", "--show-toplevel"], target, signal)).trim();
    if (!isInsideRoots(top, spec.allowedRoots)) throw new SandboxScopeError(top);
    const base = (await this.#run(["rev-parse", "--verify", "HEAD^{commit}"], top, signal)).trim();
    const name = sandboxDirName(spec.jobId);
    const branch = `${BRANCH_PREFIX}${name}`;
    const dir = path.join(spec.root, name);
    if (existsSync(dir)) throw new Error(`sandbox folder already exists: ${dir}`);
    await this.#run(["worktree", "add", "-b", branch, dir, base], top, signal);
    return Object.freeze({
      provider: "git-worktree",
      path: dir,
      created_at: new Date(this.#clock.now()).toISOString(),
      meta: Object.freeze({ repo: top, branch, base }),
    });
  }

  async diff(sandbox: Sandbox, opts: { maxPatchBytes: number }): Promise<SandboxDiff> {
    const base = meta(sandbox, "base");
    const dir = sandbox.path;
    // Stage everything in the worktree's own index so new files count too.
    await this.#run(["add", "-A"], dir);
    const nameStatus = await this.#run(
      ["diff", "--cached", "-M", "--name-status", "-z", base],
      dir,
    );
    const numstat = await this.#run(["diff", "--cached", "-M", "--numstat", "-z", base], dir);
    const patchResult = await this.#exec(
      ["diff", "--cached", "-M", base],
      dir,
      undefined,
      opts.maxPatchBytes,
    );
    if (patchResult.code !== 0) throw new GitError(["diff"], patchResult);
    const counts = parseNumstat(numstat);
    const files = parseNameStatus(nameStatus).map((f) => {
      const c = counts.get(f.path) ?? { additions: null, deletions: null };
      return { ...f, ...c };
    });
    return { files, patch: patchResult.stdout, truncated: patchResult.truncated };
  }

  async destroy(sandbox: Sandbox): Promise<void> {
    const repo = meta(sandbox, "repo");
    const branch = meta(sandbox, "branch");
    if (!branch.startsWith(BRANCH_PREFIX)) {
      throw new Error(`refusing to delete a branch DeskOS did not create: ${branch}`);
    }
    if (existsSync(sandbox.path)) {
      await this.#run(["worktree", "remove", "--force", sandbox.path], repo);
    }
    await this.#run(["worktree", "prune"], repo);
    const exists = await this.#exec(
      ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
      repo,
    );
    if (exists.code === 0) await this.#run(["branch", "-D", branch], repo);
  }

  async #run(args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
    const result = await this.#exec(args, cwd, signal);
    if (result.code !== 0) throw new GitError(args, result);
    return result.stdout;
  }

  #exec(
    args: string[],
    cwd: string,
    signal?: AbortSignal,
    maxOutputBytes = 16 * 1024 * 1024,
  ): Promise<RunProcessResult> {
    // core.longpaths: deep trees on Windows. No pager, no prompts, no color.
    return runProcess(this.#git, ["-c", "core.longpaths=true", "-c", "color.ui=false", ...args], {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat", LC_ALL: "C" },
      timeoutMs: this.#timeoutMs,
      maxOutputBytes,
      clock: this.#clock,
      ...(signal ? { signal } : {}),
    });
  }
}

function meta(sandbox: Sandbox, key: string): string {
  const v = sandbox.meta?.[key];
  if (!v) throw new Error(`sandbox record has no ${key}`);
  return v;
}

const STATUS: Record<string, ChangeStatus> = {
  A: "added",
  M: "modified",
  D: "deleted",
  R: "renamed",
  T: "modified",
  C: "added",
};

/** `--name-status -z`: status, then one path (two for renames and copies). */
export function parseNameStatus(out: string): Omit<ChangedFile, "additions" | "deletions">[] {
  const parts = out.split("\0").filter((p) => p.length > 0);
  const files: Omit<ChangedFile, "additions" | "deletions">[] = [];
  for (let i = 0; i < parts.length; ) {
    const code = (parts[i] as string)[0] as string;
    const status = STATUS[code] ?? "modified";
    if (code === "R" || code === "C") {
      const from = parts[i + 1] as string;
      const to = parts[i + 2] as string;
      files.push(code === "R" ? { path: to, status, from } : { path: to, status });
      i += 3;
    } else {
      files.push({ path: parts[i + 1] as string, status });
      i += 2;
    }
  }
  return files;
}

/**
 * `--numstat -z`: `adds\tdels\tpath\0`, or for renames `adds\tdels\t\0from\0to\0`.
 * Binary files report `-` for both counts.
 */
export function parseNumstat(
  out: string,
): Map<string, { additions: number | null; deletions: number | null }> {
  const map = new Map<string, { additions: number | null; deletions: number | null }>();
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i] as string;
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/.exec(line);
    if (!m) continue;
    const additions = m[1] === "-" ? null : Number(m[1]);
    const deletions = m[2] === "-" ? null : Number(m[2]);
    let file = m[3] as string;
    if (file === "") {
      file = parts[i + 2] as string;
      i += 2;
    }
    map.set(file, { additions, deletions });
  }
  return map;
}
