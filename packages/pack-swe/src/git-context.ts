import {
  type Clock,
  type ContextProvider,
  type ContextSubject,
  DEFAULT_NOTE_FOLDERS,
  isInsideRoots,
  oneLine,
  type ProvidedFact,
  referencesOf,
  systemClock,
} from "@deskos/core";
import { GitError, type GitExec, type GitOptions, gitRunner } from "./git.ts";

const MAX_BRANCHES = 3;
const MAX_FILES_NAMED = 8;
/** The most recently used ones; a repository can have thousands. */
const BRANCHES_READ = 1000;
const DEFAULT_POLL_MS = 15_000;

/** Looks only: takes no lock on the index, starts no file system monitor, enters no submodule. */
const READ_ONLY = { GIT_OPTIONAL_LOCKS: "0" };
const READ_CONFIG = ["-c", "core.fsmonitor=false"];

/**
 * What DeskOS itself writes into the folder. Snapshots are notes there: if
 * they counted as changes, each one would call for the next.
 */
const NOT_OWN_FILES = [
  ":(exclude,top).deskos",
  `:(exclude,top,glob)${DEFAULT_NOTE_FOLDERS["context-snapshot"]}/**/*.md`,
];

export interface GitContextOptions extends GitOptions {
  /** The workspace folder. */
  folder: string;
  /** How often `watch` looks. Default 15 s. */
  pollMs?: number;
}

interface Branch {
  name: string;
  sha: string;
  committed_at: string;
  subject: string;
}

export interface GitStatus {
  /** Null: a commit is checked out, not a branch. */
  branch: string | null;
  /** Null: nothing was committed yet. */
  sha: string | null;
  ahead: number;
  behind: number;
  files: string[];
}

/**
 * Where the work item stands in the workspace folder's repository: its
 * branches with their last commits, and what is uncommitted when one of them
 * is checked out. Design: DECISIONS.md "Repository and job facts (M5-T01,
 * part 2a)".
 */
export class GitContextProvider implements ContextProvider {
  readonly label = "Repository";
  readonly #folder: string;
  readonly #exec: GitExec;
  readonly #clock: Clock;
  readonly #pollMs: number;

  constructor(opts: GitContextOptions) {
    this.#folder = opts.folder;
    this.#exec = gitRunner(opts);
    this.#clock = opts.clock ?? systemClock;
    this.#pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  }

  async collect(subject: ContextSubject, signal: AbortSignal): Promise<ProvidedFact[]> {
    const read = await this.#read(signal);
    if (!read) return [];
    const status = parseStatus(read.status);
    const branches = parseBranches(read.branches);
    const about = branchMatcher(subject);
    const own = branches
      .filter((b) => about(b.name))
      .sort((a, b) => Number(b.name === status.branch) - Number(a.name === status.branch))
      .slice(0, MAX_BRANCHES);

    const facts: ProvidedFact[] = [];
    for (const b of own) {
      const here = b.name === status.branch;
      facts.push({ label: "Branch", value: here ? checkedOut(b.name, status) : b.name });
      facts.push(lastCommit(b, own.length > 1 ? ` on ${b.name}` : "", "item"));
      if (here) {
        const next = "Commit the uncommitted changes, or put them aside";
        facts.push(...uncommitted(status).map((f) => ({ ...f, next })));
      }
    }
    // A branch nobody made yet has no entry in the list, only a name.
    const unborn = status.sha === null && status.branch !== null && about(status.branch);
    if (own.length > 0 || (subject.status !== "in_progress" && !unborn)) return facts;

    // Nothing says which branch is the item's. What is checked out may be, and the label says no more.
    const label = unborn ? "Branch" : "Checked out now";
    const name = status.branch ?? `no branch, at ${status.sha?.slice(0, 7) ?? "nothing"}`;
    facts.push({ label, value: checkedOut(name, status) });
    const current = branches.find((b) => b.name === status.branch);
    if (current) facts.push(lastCommit(current, "", "workspace"));
    facts.push(...uncommitted(status));
    return facts;
  }

  /** Looks every so often: nothing tells of an edit in a big tree at a lower price. */
  watch(changed: () => void): () => void {
    const stop = new AbortController();
    let last: string | undefined;
    let timer: { cancel(): void } | undefined;
    const look = async () => {
      try {
        const read = await this.#read(stop.signal);
        const now = read ? `${read.status}\0\0${read.branches}` : "";
        if (stop.signal.aborted) return;
        const before = last;
        last = now;
        if (before !== undefined && before !== now) changed();
      } catch {
        // `collect` says what is wrong; here the next look may work.
      } finally {
        if (!stop.signal.aborted) timer = this.#clock.setTimeout(() => void look(), this.#pollMs);
      }
    };
    void look();
    return () => {
      stop.abort();
      timer?.cancel();
    };
  }

  /** Null when the folder is not a repository of its own. */
  async #read(signal: AbortSignal): Promise<{ status: string; branches: string } | null> {
    const exec = (args: string[]) =>
      this.#exec([...READ_CONFIG, ...args], this.#folder, { signal, env: READ_ONLY });
    const run = async (args: string[]) => {
      const result = await exec(args);
      if (result.code !== 0) throw new GitError(args, result);
      return result.stdout;
    };
    const topArgs = ["rev-parse", "--show-toplevel"];
    const top = await exec(topArgs);
    if (top.code === 128 && /not a git repository/i.test(top.stderr)) return null;
    if (top.code !== 0) throw new GitError(topArgs, top);
    // A repository further up holds more than this workspace.
    if (!isInsideRoots(top.stdout.trim(), [this.#folder])) return null;
    const status = await run([
      "status",
      "--porcelain=v2",
      "--branch",
      "-z",
      "--untracked-files=normal",
      "--ignore-submodules=all",
      "--",
      ".",
      ...NOT_OWN_FILES,
    ]);
    const branches = await run([
      "for-each-ref",
      "--sort=-committerdate",
      `--count=${BRANCHES_READ}`,
      "--format=%(refname:lstrip=2)%00%(objectname)%00%(committerdate:iso-strict)%00%(contents:subject)",
      "refs/heads",
    ]);
    return { status, branches };
  }
}

/**
 * The branch checked out where a command runs, for the terminal history. Null
 * when there is none, git cannot say, or the repository holds more than
 * `within` (the workspace folder).
 */
export async function checkedOutBranch(
  cwd: string,
  within: string,
  opts: GitOptions = {},
): Promise<string | null> {
  const exec = gitRunner({ timeoutMs: 5000, ...opts });
  const read = async (args: string[]) => {
    const result = await exec([...READ_CONFIG, ...args], cwd, { env: READ_ONLY });
    return result.code === 0 ? result.stdout.trim() : "";
  };
  try {
    const top = await read(["rev-parse", "--show-toplevel"]);
    if (top === "" || !isInsideRoots(top, [within])) return null;
    return (await read(["symbolic-ref", "--short", "-q", "HEAD"])) || null;
  } catch {
    // No git on this machine.
    return null;
  }
}

/** Branches everybody works on: never one item's, whatever its text says. */
const SHARED = new Set(["main", "master", "develop", "development", "dev", "trunk", "staging"]);

/**
 * Whether a branch is the work item's: the item names it, or it carries the
 * item's ticket key (`ABC-123`) or issue number (`12-fix-login`, `issue-12`).
 * `repository` (`owner/name`) is where the branch is, when known: another
 * repository's issue numbers then do not count.
 */
export function branchMatcher(
  subject: ContextSubject,
  repository?: string,
): (branch: string) => boolean {
  const { source_ref: ref = "", links = [] } = subject.item;
  const text = [subject.title, ref, ...links, subject.body].join("\n");
  // Keys from what identifies the item. Its text may mention other tickets.
  const keys = [subject.title, ref, ...links].flatMap(
    (t) => t.match(/\b[A-Z][A-Z0-9]{1,9}-[1-9]\d{0,6}\b/g) ?? [],
  );
  // The item's own issues, not every one its text mentions.
  const own = referencesOf({ ...subject, body: "" }).links;
  const issues = own
    .filter((l) => !repository || l.toLowerCase().includes(`/${repository.toLowerCase()}/issues/`))
    .flatMap((l) => /\/issues\/(\d{1,9})(?:[?#]|$)/.exec(l)?.[1] ?? []);
  const patterns = [
    ...keys.map((k) => new RegExp(`(?:^|[^a-z0-9])${k}(?![a-z0-9])`, "i")),
    ...issues.map((n) => new RegExp(`(?:^|/)(?:(?:issue|gh)[-_/]?)?${n}(?:[-_]|$)`, "i")),
  ];
  return (branch) =>
    !SHARED.has(branch.toLowerCase()) &&
    (patterns.some((p) => p.test(branch)) || namesBranch(text, branch));
}

/** The whole name, and only one that is not also a plain word. */
function namesBranch(text: string, branch: string): boolean {
  if (!/[-_/\d]/.test(branch)) return false;
  for (let at = text.indexOf(branch); at !== -1; at = text.indexOf(branch, at + 1)) {
    const before = text.slice(Math.max(0, at - 1), at);
    const after = text.slice(at + branch.length, at + branch.length + 2);
    // A dot or a slash goes on with the name only when more of it follows.
    if (!/[\p{L}\p{N}_/.-]/u.test(before) && !/^(?:[\p{L}\p{N}_-]|[/.][\p{L}\p{N}_-])/u.test(after))
      return true;
  }
  return false;
}

function checkedOut(name: string, { ahead, behind }: GitStatus): string {
  const parts = ["checked out"];
  if (ahead > 0) parts.push(`${ahead} ahead of its remote`);
  if (behind > 0) parts.push(`${behind} behind its remote`);
  return `${name} (${parts.join(", ")})`;
}

const lastCommit = (b: Branch, where: string, activity: "item" | "workspace"): ProvidedFact => ({
  activity,
  label: "Last commit",
  value: `${oneLine(b.subject) || "(no message)"} (${b.sha.slice(0, 7)}${where})`,
  ...(b.committed_at === "" ? {} : { observed_at: b.committed_at }),
});

function uncommitted({ files }: GitStatus): ProvidedFact[] {
  if (files.length === 0) return [];
  const named = files.slice(0, MAX_FILES_NAMED).map(oneLine).join(", ");
  const more = files.length - MAX_FILES_NAMED;
  const count = `${files.length} ${files.length === 1 ? "file" : "files"}`;
  return [
    {
      label: "Uncommitted changes",
      value: `${count}: ${named}${more > 0 ? `, and ${more} more` : ""}`,
    },
  ];
}

function parseBranches(out: string): Branch[] {
  return out
    .split("\n")
    .map((l) => l.split("\0"))
    .filter((p) => p.length === 4)
    .map(([name, sha, committed_at, subject]) => ({ name, sha, committed_at, subject }) as Branch);
}

/** `status --porcelain=v2 --branch -z`. */
export function parseStatus(out: string): GitStatus {
  const status: GitStatus = { branch: null, sha: null, ahead: 0, behind: 0, files: [] };
  const parts = out.split("\0");
  /** The path comes after this many fields, and may hold spaces. */
  const pathAfter = (entry: string, fields: number) => entry.split(" ").slice(fields).join(" ");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i] as string;
    if (entry.startsWith("# ")) {
      const [, key, ...rest] = entry.split(" ");
      const value = rest.join(" ");
      if (key === "branch.oid" && value !== "(initial)") status.sha = value;
      if (key === "branch.head" && value !== "(detached)") status.branch = value;
      const ab = key === "branch.ab" ? /^\+(\d+) -(\d+)$/.exec(value) : null;
      if (ab) {
        status.ahead = Number(ab[1]);
        status.behind = Number(ab[2]);
      }
    } else if (entry.startsWith("1 ")) status.files.push(pathAfter(entry, 8));
    else if (entry.startsWith("u ")) status.files.push(pathAfter(entry, 10));
    else if (entry.startsWith("? ")) status.files.push(entry.slice(2));
    else if (entry.startsWith("2 ")) {
      status.files.push(pathAfter(entry, 9));
      // The old name follows as a part of its own.
      i++;
    }
  }
  return status;
}
