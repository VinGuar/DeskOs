import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type ChangedFile,
  type ChangeStatus,
  type Clock,
  type DeliveryMode,
  type DeliveryResult,
  isInsideRoots,
  KeyedLock,
  type PreparedDelivery,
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

/** The one delivery mode for now: fast-forward the branch the job started from. */
export const MERGE_MODE = "merge";

/**
 * One delivery at a time per repository, across every provider instance.
 * Two approvals decided together would otherwise both read the target, and
 * the second fast-forward fails because the first moved it (seen in the
 * M2 exit demo, 2026-12-22).
 */
const deliveries = new KeyedLock();

/** Identity for DeskOS's own commit when the user has none configured. */
const FALLBACK_IDENTITY = ["-c", "user.name=DeskOS", "-c", "user.email=deskos@localhost"];

/** The work in the sandbox is not what was approved. */
export class WorkChangedError extends Error {
  constructor(detail: string) {
    super(`the work changed after it was approved (${detail}); approve it again`);
    this.name = "WorkChangedError";
  }
}

/** The target branch moved and its changes conflict with the job's. */
export class MergeConflictError extends Error {
  readonly into: string;
  constructor(into: string, stderr: string) {
    super(
      `the changes conflict with ${into}; request changes so the agent can resolve them${stderr ? ` (${stderr})` : ""}`,
    );
    this.name = "MergeConflictError";
    this.into = into;
  }
}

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
  /** Added to this process's environment for every git call (tests: a hermetic config). */
  env?: Readonly<Record<string, string>>;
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
  readonly #env: Readonly<Record<string, string>>;

  constructor(opts: WorktreeProviderOptions = {}) {
    this.#env = opts.env ?? {};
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
    // The branch checked out now is where the work goes back to. Detached: nowhere to merge.
    const current = await this.#exec(["symbolic-ref", "--quiet", "--short", "HEAD"], top, signal);
    const into = current.code === 0 ? current.stdout.trim() : "";
    const name = sandboxDirName(spec.jobId);
    const branch = `${BRANCH_PREFIX}${name}`;
    const dir = path.join(spec.root, name);
    if (existsSync(dir)) throw new Error(`sandbox folder already exists: ${dir}`);
    await this.#run(["worktree", "add", "-b", branch, dir, base], top, signal);
    return Object.freeze({
      provider: "git-worktree",
      path: dir,
      created_at: new Date(this.#clock.now()).toISOString(),
      meta: Object.freeze({ repo: top, branch, base, ...(into ? { into } : {}) }),
    });
  }

  deliveryModes(sandbox: Sandbox): readonly DeliveryMode[] {
    const into = sandbox.meta?.into;
    return into ? [{ id: MERGE_MODE, label: `Merge into ${into}` }] : [];
  }

  /** Commits whatever the agent left uncommitted, so the approval names one commit. */
  async prepare(
    sandbox: Sandbox,
    opts: { mode: string; message: string },
  ): Promise<PreparedDelivery> {
    if (opts.mode !== MERGE_MODE) throw new Error(`unknown delivery mode: ${opts.mode}`);
    const into = meta(sandbox, "into");
    const base = meta(sandbox, "base");
    const branch = meta(sandbox, "branch");
    const dir = sandbox.path;
    await this.#run(["add", "-A"], dir);
    const staged = await this.#exec(["diff", "--cached", "--quiet"], dir);
    if (staged.code === 1) {
      await this.#run(
        [...(await this.#identity(dir)), "commit", "--no-verify", "-q", "-m", opts.message],
        dir,
      );
    } else if (staged.code !== 0) {
      throw new GitError(["diff", "--cached", "--quiet"], staged);
    }
    const head = await this.#head(dir);
    if (head === base) throw new Error("there is nothing to deliver: the agent changed nothing");
    return {
      params: { head, into, base },
      summary: `Merge ${branch} (${head.slice(0, 12)}) into ${into}`,
    };
  }

  /**
   * Moves `into` forward to the approved commit. Never forces: if `into` has
   * moved since, it is merged into the sandbox first (a conflict aborts and
   * leaves everything as it was), then `into` fast-forwards.
   */
  async deliver(
    sandbox: Sandbox,
    opts: { mode: string; params: Readonly<Record<string, string>> },
  ): Promise<DeliveryResult> {
    if (opts.mode !== MERGE_MODE) throw new Error(`unknown delivery mode: ${opts.mode}`);
    const repo = meta(sandbox, "repo");
    return deliveries.run(path.resolve(repo).toLowerCase(), () => this.#deliver(sandbox, opts));
  }

  async #deliver(
    sandbox: Sandbox,
    opts: { mode: string; params: Readonly<Record<string, string>> },
  ): Promise<DeliveryResult> {
    const { head, into } = opts.params;
    if (!head || !/^[0-9a-f]{40,64}$/.test(head)) throw new WorkChangedError("no commit named");
    if (into !== meta(sandbox, "into")) throw new WorkChangedError("a different target");
    const dir = sandbox.path;
    const repo = meta(sandbox, "repo");
    if ((await this.#head(dir)) !== head) throw new WorkChangedError("new commits");
    if ((await this.#run(["status", "--porcelain"], dir)).trim() !== "") {
      throw new WorkChangedError("uncommitted edits");
    }
    const target = await this.#head(repo, `refs/heads/${into}`);
    let result = head;
    const isAncestor = await this.#exec(["merge-base", "--is-ancestor", target, head], dir);
    if (isAncestor.code !== 0) {
      const merged = await this.#exec(
        [...(await this.#identity(dir)), "merge", "--no-verify", "--no-edit", "-q", target],
        dir,
      );
      if (merged.code !== 0) {
        await this.#exec(["merge", "--abort"], dir);
        throw new MergeConflictError(into, merged.stdout.trim() || merged.stderr.trim());
      }
      result = await this.#head(dir);
    }
    const checkedOut = await this.#worktreeOf(repo, into);
    if (checkedOut) {
      // Updates the files there too; git refuses if that would overwrite local edits.
      await this.#run(["merge", "--ff-only", "-q", result], checkedOut);
    } else {
      // Compare-and-swap: fails if the branch moved while we worked.
      await this.#run(["update-ref", `refs/heads/${into}`, result, target], repo);
    }
    return {
      summary: `Merged into ${into} at ${result.slice(0, 12)}`,
      meta: { into, merged: result },
    };
  }

  async #head(dir: string, ref = "HEAD"): Promise<string> {
    return (await this.#run(["rev-parse", "--verify", `${ref}^{commit}`], dir)).trim();
  }

  /** The user's own identity when configured; otherwise a DeskOS one, so the commit still works. */
  async #identity(dir: string): Promise<string[]> {
    const name = await this.#exec(["config", "user.name"], dir);
    const email = await this.#exec(["config", "user.email"], dir);
    const ok = name.code === 0 && name.stdout.trim() && email.code === 0 && email.stdout.trim();
    return ok ? [] : FALLBACK_IDENTITY;
  }

  /** The worktree that has `branch` checked out, if any. */
  async #worktreeOf(repo: string, branch: string): Promise<string | null> {
    const out = await this.#run(["worktree", "list", "--porcelain"], repo);
    for (const block of out.split(/\r?\n\r?\n/)) {
      const lines = block.split(/\r?\n/);
      const wt = lines.find((l) => l.startsWith("worktree "))?.slice("worktree ".length);
      if (wt && lines.includes(`branch refs/heads/${branch}`)) return wt;
    }
    return null;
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
    // core.longpaths: deep trees on Windows. No pager, no prompts, no color. No hooks: a
    // hooks path can point into files the agent wrote, and DeskOS's own steps need none.
    return runProcess(
      this.#git,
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
          ...this.#env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_PAGER: "cat",
          LC_ALL: "C",
        },
        timeoutMs: this.#timeoutMs,
        maxOutputBytes,
        clock: this.#clock,
        ...(signal ? { signal } : {}),
      },
    );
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
