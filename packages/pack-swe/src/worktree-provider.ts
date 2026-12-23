import { existsSync } from "node:fs";
import { readdir, readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type ChangedFile,
  type ChangeStatus,
  type Clock,
  type DeliveryMode,
  type DeliveryResult,
  type DeliveryScope,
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
import { destinationOf, sameDestination } from "./destination.ts";

/** Branches DeskOS creates and is allowed to delete. Nothing else is touched. */
export const BRANCH_PREFIX = "deskos/";

/** Fast-forward the branch the job started from. */
export const MERGE_MODE = "merge";

/**
 * Send the job's branch to a remote the workspace allows. Offered only when
 * the workspace names that destination. Design: DECISIONS.md "Pushing a
 * job's branch (M4-T06, part 3b-1)".
 */
export const PUSH_MODE = "push";

const LOOK_TIMEOUT_MS = 30_000;
const PUSH_TIMEOUT_MS = 5 * 60_000;

/**
 * For calls that reach a remote: use a login the owner already has, never ask
 * for one, and give up on a connection that stands still.
 */
const REMOTE_ENV = { GCM_INTERACTIVE: "never", SSH_ASKPASS_REQUIRE: "never" };
const REMOTE_CONFIG = ["-c", "http.lowSpeedLimit=1", "-c", "http.lowSpeedTime=30"];

/**
 * One delivery at a time per repository, across every provider instance.
 * Two approvals decided together would otherwise both read the target, and
 * the second fast-forward fails because the first moved it (seen in the
 * M2 exit demo, 2026-12-22).
 */
const deliveries = new KeyedLock();

/**
 * One look at, or change to, a repository's list of worktrees at a time. Git
 * does not guard it: a call that meets a worktree another call is still
 * making fails with "failed to read .git/worktrees/<name>/commondir" (seen
 * on CI, 2026-12-23, with jobs started together). Taken inside `deliveries`,
 * never around it.
 */
const worktrees = new KeyedLock();
const lockKey = (repo: string) => path.resolve(repo).toLowerCase();

/** Identity for DeskOS's own commit when the user has none configured. */
/**
 * For git in a sandbox, where the agent wrote every file: no file system
 * monitor, and never a look into a nested repository, whose config the agent
 * wrote too. `#sandboxGit` also pins the worktree's own folder.
 */
const SANDBOX_CONFIG = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "diff.ignoreSubmodules=all",
  "-c",
  "submodule.recurse=false",
];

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

/** The remote could not be asked, or did not take the branch. */
export class RemoteError extends Error {
  constructor(what: string, result: RunProcessResult) {
    super(`${what}: ${result.timedOut ? "it took too long" : remoteReason(result.stderr)}`);
    this.name = "RemoteError";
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
    await worktrees.run(lockKey(top), async () => {
      // It may have been stopped while it waited.
      signal.throwIfAborted();
      if (existsSync(dir)) throw new Error(`sandbox folder already exists: ${dir}`);
      await this.#run(["worktree", "add", "-b", branch, dir, base], top, signal);
    });
    return Object.freeze({
      provider: "git-worktree",
      path: dir,
      created_at: new Date(this.#clock.now()).toISOString(),
      meta: Object.freeze({ repo: top, branch, base, ...(into ? { into } : {}) }),
    });
  }

  async deliveryModes(sandbox: Sandbox, scope: DeliveryScope = {}): Promise<DeliveryMode[]> {
    const into = sandbox.meta?.into;
    if (!into) return [];
    const modes: DeliveryMode[] = [{ id: MERGE_MODE, label: `Merge into ${into}` }];
    const remote = await this.#remote(meta(sandbox, "repo"), scope);
    if (remote) {
      const { destination } = remote;
      modes.push({ id: PUSH_MODE, label: `Push to ${destination}`, destination });
    }
    return modes;
  }

  /** Commits whatever the agent left uncommitted, so the approval names one commit. */
  async prepare(
    sandbox: Sandbox,
    opts: { mode: string; message: string } & DeliveryScope,
  ): Promise<PreparedDelivery> {
    if (opts.mode !== MERGE_MODE && opts.mode !== PUSH_MODE) {
      throw new Error(`unknown delivery mode: ${opts.mode}`);
    }
    const into = meta(sandbox, "into");
    const base = meta(sandbox, "base");
    const branch = meta(sandbox, "branch");
    const git = await this.#sandboxGit(sandbox);
    await git.run(["add", "-A"]);
    const staged = await git.exec(["diff", "--cached", "--quiet"]);
    if (staged.code === 1) {
      const identity = await this.#identity(meta(sandbox, "repo"));
      await git.run([...identity, "commit", "--no-verify", "-q", "-m", opts.message]);
    } else if (staged.code !== 0) {
      throw new GitError(["diff", "--cached", "--quiet"], staged);
    }
    const head = await git.head();
    if (head === base) throw new Error("there is nothing to deliver: the agent changed nothing");
    if (opts.mode === PUSH_MODE) return this.#preparePush(sandbox, head, opts);
    return {
      params: { head, into, base },
      summary: `Merge ${branch} (${head.slice(0, 12)}) into ${into}`,
    };
  }

  /** Looks at the remote (reads only), so what cannot work fails before the owner is asked. */
  async #preparePush(
    sandbox: Sandbox,
    head: string,
    scope: DeliveryScope,
  ): Promise<PreparedDelivery> {
    const repo = meta(sandbox, "repo");
    const into = meta(sandbox, "into");
    const base = meta(sandbox, "base");
    const branch = meta(sandbox, "branch");
    const remote = await this.#remote(repo, scope);
    if (!remote) throw new Error("this workspace names no place the work may be pushed to");
    const { name, destination } = remote;
    const refs = [`refs/heads/${into}`, `refs/heads/${branch}`];
    const seen = await this.#exec(
      [...REMOTE_CONFIG, "ls-remote", name, ...refs],
      repo,
      undefined,
      undefined,
      { timeoutMs: LOOK_TIMEOUT_MS, env: REMOTE_ENV },
    );
    if (seen.code !== 0) throw new RemoteError(`could not look at ${destination}`, seen);
    const at = (ref: string) =>
      seen.stdout
        .split(/\r?\n/)
        .find((l) => l.endsWith(`\t${ref}`))
        ?.split("\t")[0];
    const target = at(`refs/heads/${into}`);
    if (!target) throw new Error(`${destination} has no branch ${into}`);
    const there = at(`refs/heads/${branch}`);
    if (there && !(await this.#isAncestor(repo, there, head))) {
      throw new Error(`${destination} already has other work on ${branch}`);
    }
    // A push also publishes the owner's own commits under the job's. Say how many.
    const known = await this.#exec(["cat-file", "-e", `${target}^{commit}`], repo);
    const not = known.code === 0 ? [target] : [`--remotes=${name}`];
    const own = Number(await this.#run(["rev-list", "--count", base, "--not", ...not], repo));
    const extra =
      own > 0
        ? `. This also publishes ${own} earlier ${own === 1 ? "commit" : "commits"} of yours not on ${into} there`
        : "";
    return {
      params: { head, into, base, branch, destination },
      summary: `Push ${branch} (${head.slice(0, 12)}) to ${destination}${extra}`,
    };
  }

  /**
   * Merge: moves `into` forward to the approved commit. Never forces: if `into` has
   * moved since, it is merged into the sandbox first (a conflict aborts and
   * leaves everything as it was), then `into` fast-forwards.
   */
  async deliver(
    sandbox: Sandbox,
    opts: { mode: string; params: Readonly<Record<string, string>> } & DeliveryScope,
  ): Promise<DeliveryResult> {
    if (opts.mode === PUSH_MODE) return this.#push(sandbox, opts.params, opts);
    if (opts.mode !== MERGE_MODE) throw new Error(`unknown delivery mode: ${opts.mode}`);
    const repo = meta(sandbox, "repo");
    return deliveries.run(lockKey(repo), () => this.#merge(sandbox, opts.params));
  }

  /** Refuses unless the sandbox holds exactly the approved commit and nothing else. */
  async #approvedWork(
    sandbox: Sandbox,
    params: Readonly<Record<string, string>>,
  ): Promise<{ head: string; into: string }> {
    const { head, into } = params;
    if (!head || !/^[0-9a-f]{40,64}$/.test(head)) throw new WorkChangedError("no commit named");
    if (into !== meta(sandbox, "into")) throw new WorkChangedError("a different target");
    const git = await this.#sandboxGit(sandbox);
    if ((await git.head()) !== head) throw new WorkChangedError("new commits");
    if ((await git.run(["status", "--porcelain"])).trim() !== "") {
      throw new WorkChangedError("uncommitted edits");
    }
    return { head, into };
  }

  /**
   * Sends exactly the approved commit to the job's own branch on the remote.
   * Creates that branch or moves it forward, never forced, and nothing else:
   * no tags, no submodules. Safe to repeat. Runs in the repository, not in the
   * sandbox, where the agent could have changed what git reads.
   */
  async #push(
    sandbox: Sandbox,
    params: Readonly<Record<string, string>>,
    scope: DeliveryScope,
  ): Promise<DeliveryResult> {
    const { head, into } = await this.#approvedWork(sandbox, params);
    const repo = meta(sandbox, "repo");
    const branch = meta(sandbox, "branch");
    if (!branch.startsWith(BRANCH_PREFIX) || params.branch !== branch) {
      throw new WorkChangedError("a different branch");
    }
    if ((await this.#head(repo, `refs/heads/${branch}`)) !== head) {
      throw new WorkChangedError("new commits");
    }
    const remote = await this.#remote(repo, scope);
    if (!remote || remote.destination !== params.destination) {
      throw new WorkChangedError("a different destination");
    }
    const { name, destination } = remote;
    const pushed = await this.#exec(
      [
        ...REMOTE_CONFIG,
        "push",
        "--no-verify",
        "--no-follow-tags",
        "--recurse-submodules=no",
        name,
        `${head}:refs/heads/${branch}`,
      ],
      repo,
      undefined,
      undefined,
      { timeoutMs: PUSH_TIMEOUT_MS, env: REMOTE_ENV },
    );
    if (pushed.code !== 0) throw new RemoteError(`could not push to ${destination}`, pushed);
    return {
      summary: `Pushed ${branch} to ${destination} at ${head.slice(0, 12)}`,
      meta: { destination, branch, pushed: head, into },
    };
  }

  /**
   * The remote that leads to a destination the workspace allows: `origin` if
   * it does, otherwise the only one. Null when there is none, or no clear one.
   */
  async #remote(
    repo: string,
    scope: DeliveryScope,
  ): Promise<{ name: string; destination: string } | null> {
    const allowed = scope.destinations ?? [];
    if (allowed.length === 0) return null;
    const found: { name: string; destination: string }[] = [];
    for (const name of lines(await this.#run(["remote"], repo))) {
      // Reading and pushing must lead to the same single place.
      const urls: string[] = [];
      for (const which of [[], ["--push"]]) {
        const r = await this.#exec(["remote", "get-url", "--all", ...which, name], repo);
        const listed = r.code === 0 ? lines(r.stdout) : [];
        urls.push(listed.length === 1 ? (listed[0] as string) : "");
      }
      const [from, to] = urls.map(destinationOf);
      if (!from || !to || !sameDestination(from, to)) continue;
      const destination = allowed.find((d) => sameDestination(d, to));
      if (destination) found.push({ name, destination });
    }
    return found.find((r) => r.name === "origin") ?? (found.length === 1 ? found[0] : null) ?? null;
  }

  async #isAncestor(repo: string, older: string, newer: string): Promise<boolean> {
    // Also false when `older` is not known here at all.
    return (await this.#exec(["merge-base", "--is-ancestor", older, newer], repo)).code === 0;
  }

  async #merge(
    sandbox: Sandbox,
    params: Readonly<Record<string, string>>,
  ): Promise<DeliveryResult> {
    const { head, into } = await this.#approvedWork(sandbox, params);
    const git = await this.#sandboxGit(sandbox);
    const repo = meta(sandbox, "repo");
    const target = await this.#head(repo, `refs/heads/${into}`);
    let result = head;
    const isAncestor = await git.exec(["merge-base", "--is-ancestor", target, head]);
    if (isAncestor.code !== 0) {
      const identity = await this.#identity(repo);
      const merged = await git.exec([
        ...identity,
        "merge",
        "--no-verify",
        "--no-edit",
        "-q",
        target,
      ]);
      if (merged.code !== 0) {
        await git.exec(["merge", "--abort"]);
        throw new MergeConflictError(into, merged.stdout.trim() || merged.stderr.trim());
      }
      result = await git.head();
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
    const out = await worktrees.run(lockKey(repo), () =>
      this.#run(["worktree", "list", "--porcelain"], repo),
    );
    for (const block of out.split(/\r?\n\r?\n/)) {
      const lines = block.split(/\r?\n/);
      const wt = lines.find((l) => l.startsWith("worktree "))?.slice("worktree ".length);
      if (wt && lines.includes(`branch refs/heads/${branch}`)) return wt;
    }
    return null;
  }

  async diff(sandbox: Sandbox, opts: { maxPatchBytes: number }): Promise<SandboxDiff> {
    const base = meta(sandbox, "base");
    const git = await this.#sandboxGit(sandbox);
    // Stage everything in the worktree's own index so new files count too.
    await git.run(["add", "-A"]);
    const nameStatus = await git.run(["diff", "--cached", "-M", "--name-status", "-z", base]);
    const numstat = await git.run(["diff", "--cached", "-M", "--numstat", "-z", base]);
    const patchResult = await git.exec(["diff", "--cached", "-M", base], opts.maxPatchBytes);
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
    await worktrees.run(lockKey(repo), async () => {
      if (existsSync(sandbox.path)) {
        await this.#run(["worktree", "remove", "--force", sandbox.path], repo);
      }
      await this.#run(["worktree", "prune"], repo);
    });
    const exists = await this.#exec(
      ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
      repo,
    );
    if (exists.code === 0) await this.#run(["branch", "-D", branch], repo);
  }

  /**
   * Git in a sandbox. The agent may have rewritten its `.git` file to name a
   * git folder of its own, whose config git would obey (a file system monitor
   * or a filter is a command). So git is told the worktree's own folder, found
   * from the repository, and never reads that file.
   */
  async #sandboxGit(sandbox: Sandbox) {
    const dir = sandbox.path;
    const env = { GIT_DIR: await this.#adminDir(sandbox), GIT_WORK_TREE: dir };
    const exec = (args: string[], maxOutputBytes?: number) =>
      this.#exec([...SANDBOX_CONFIG, ...args], dir, undefined, maxOutputBytes, { env });
    const run = async (args: string[]) => {
      const result = await exec(args);
      if (result.code !== 0) throw new GitError(args, result);
      return result.stdout;
    };
    const head = async () => (await run(["rev-parse", "--verify", "HEAD^{commit}"])).trim();
    return { exec, run, head };
  }

  /** The worktree's folder in the repository's git folder: the one whose `gitdir` names the sandbox. */
  async #adminDir(sandbox: Sandbox): Promise<string> {
    const repo = meta(sandbox, "repo");
    const common = (await this.#run(["rev-parse", "--git-common-dir"], repo)).trim();
    const root = path.join(path.resolve(repo, common), "worktrees");
    const want = await realpath(sandbox.path).catch(() => null);
    for (const name of want === null ? [] : await readdir(root).catch(() => [])) {
      const named = await readFile(path.join(root, name, "gitdir"), "utf8").catch(() => "");
      const gitdir = named.trim();
      if (path.basename(gitdir) !== ".git") continue;
      if ((await realpath(path.dirname(gitdir)).catch(() => null)) === want) {
        return path.join(root, name);
      }
    }
    throw new Error(`the sandbox is no longer a worktree of ${repo}: ${sandbox.path}`);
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
    extra: { timeoutMs?: number; env?: Readonly<Record<string, string>> } = {},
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
          ...extra.env,
        },
        timeoutMs: extra.timeoutMs ?? this.#timeoutMs,
        maxOutputBytes,
        clock: this.#clock,
        ...(signal ? { signal } : {}),
      },
    );
  }
}

function lines(out: string): string[] {
  return out.split(/\r?\n/).filter((l) => l !== "");
}

/** What git and the remote said, short, on one line, and without a login from a URL. */
export function remoteReason(stderr: string): string {
  const text = stderr
    .replace(/\/\/[^/\s]*@/g, "//")
    .replace(/\p{Cc}+/gu, " ")
    .trim();
  return text.length > 400 ? `${text.slice(0, 400)}...` : text || "no reason given";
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
