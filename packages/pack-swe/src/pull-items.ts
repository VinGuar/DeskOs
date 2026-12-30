import { type ConnectedItems, KeyedLock, oneLine, queryTerms, type RawItem } from "@deskos/core";

const MAX_NAMED = 5;

/** What is kept of each item, so that a question does not read every file again. */
export interface Pull {
  type: "pull";
  repository: string;
  number: number;
  title: string;
  words: readonly string[];
  state: "open" | "open, draft" | "merged" | "closed";
  branch: string;
  sha: string;
  author: string | undefined;
  /** The owner opened it. */
  mine: boolean;
  /** Its address, in lower case. */
  url: string | undefined;
  /** Addresses of the issues it says it closes, in lower case. */
  closes: readonly string[];
  /** Who was asked for a review and has not given one since. */
  asked: readonly string[];
  at: string | undefined;
}
interface Review {
  type: "review";
  repository: string;
  number: number;
  by: string;
  verdict: string;
  at: string;
}
interface Checks {
  type: "checks";
  repository: string;
  sha: string;
  /** Of two with one key the one with the higher `order` counts. */
  checks: readonly { key: string; name: string; result: CheckResult; order: number }[];
  at: string | undefined;
}
interface Threads {
  type: "threads";
  repository: string;
  number: number;
  /** False when there may be more. */
  complete: boolean;
  threads: readonly { by: string; path: string; outdated: boolean }[];
  at: string | undefined;
}
export type Known = Pull | Review | Checks | Threads;

/** In the order they are told. */
export const CHECK_RESULTS = ["failed", "needs action", "cancelled", "running", "passed"] as const;
type CheckResult = (typeof CHECK_RESULTS)[number];

interface Entry {
  known: Map<string, Known>;
  /** Source ids to read again before the next answer. */
  dirty: Set<string> | "all";
}

/**
 * Pull requests, with their reviews, open comments, and checks, as the
 * workspace's code hosts brought them in. Reads again only what changed.
 */
export class PullItems {
  readonly #items: ConnectedItems;
  readonly #entries = new Map<string, Entry>();
  readonly #lock = new KeyedLock();

  /** Follows the items for as long as the feature that made them available is loaded. */
  constructor(items: ConnectedItems) {
    this.#items = items;
    items.subscribe((connector, sourceIds) => {
      const entry = this.#entries.get(connector);
      if (!entry || entry.dirty === "all") return;
      if (sourceIds === null) entry.dirty = "all";
      else for (const id of sourceIds) entry.dirty.add(id);
    });
  }

  /** Everything known of each code host, by source id. */
  async *read(signal: AbortSignal): AsyncGenerator<[string, ReadonlyMap<string, Known>]> {
    const connectors = this.#items.connectors("vcs");
    for (const id of this.#entries.keys()) if (!connectors.includes(id)) this.#entries.delete(id);
    for (const connector of connectors) {
      const all = await this.#ready(connector);
      signal.throwIfAborted();
      yield [connector, all];
    }
  }

  #ready(connector: string): Promise<ReadonlyMap<string, Known>> {
    return this.#lock.run(connector, async () => {
      let entry = this.#entries.get(connector);
      if (!entry) {
        entry = { known: new Map(), dirty: "all" };
        this.#entries.set(connector, entry);
      }
      const { dirty } = entry;
      entry.dirty = new Set();
      try {
        if (dirty === "all") {
          const items = await this.#items.list(connector);
          entry.known.clear();
          for (const item of items) put(entry.known, item.source_id, item);
        } else {
          for (const id of dirty) put(entry.known, id, await this.#items.get(connector, id));
        }
      } catch (err) {
        entry.dirty = "all";
        throw err;
      }
      return entry.known;
    });
  }
}

function put(known: Map<string, Known>, id: string, item: RawItem | undefined): void {
  const read = item && readItem(item);
  if (read) known.set(id, read);
  else known.delete(id);
}

/** The newest run of each check on the newest commit: older commits say nothing about what would be merged. */
export function latestChecks(pull: Pull, all: ReadonlyMap<string, Known>) {
  const latest = new Map<
    string,
    Checks["checks"][number] & { id: string; at: string | undefined }
  >();
  for (const [id, item] of all) {
    if (item.type !== "checks" || item.sha !== pull.sha || !same(item, pull)) continue;
    for (const check of item.checks) {
      const before = latest.get(check.key);
      if (!before || before.order < check.order)
        latest.set(check.key, { ...check, id, at: item.at });
    }
  }
  return [...latest.values()];
}

/** The thing itself, also when the address goes on to one of its pages or comments. */
export const PULL_ADDRESS = /^(https:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/\d{1,9})(?:[/?#]|$)/i;
export const ISSUE_ADDRESS = /^(https:\/\/[^/]+\/[^/]+\/[^/]+\/issues\/\d{1,9})(?:[/?#]|$)/i;
/** The words after which a code host closes an issue when the pull request is merged. */
const CLOSES =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?[ \t]{1,3}(?:(?:([\w.-]{1,100}\/[\w.-]{1,100}))?#(\d{1,9})\b|(https:\/\/[^\s/]{1,200}\/[^\s/]{1,100}\/[^\s/]{1,100}\/issues\/\d{1,9})\b)/gi;

function closedBy(body: string, repository: string, url: string | undefined): string[] {
  const site = /^https:\/\/[^/]+/.exec(url ?? "")?.[0];
  return [...body.matchAll(CLOSES)].flatMap(([, elsewhere, number, address]) => {
    if (address !== undefined) return [address.toLowerCase()];
    if (site === undefined) return [];
    return [`${site}/${elsewhere ?? repository}/issues/${number}`.toLowerCase()];
  });
}

export const same = (a: { repository: string }, b: { repository: string }): boolean =>
  a.repository.toLowerCase() === b.repository.toLowerCase();

export const moment = (at: string | undefined): number =>
  at === undefined ? 0 : Date.parse(at) || 0;

/** A few names, and how many more there are. */
export function listed(names: readonly string[]): string {
  const more = names.length - MAX_NAMED;
  const shown = names.slice(0, MAX_NAMED).map(oneLine).join(", ");
  return more > 0 ? `${shown}, and ${more} more` : shown;
}

const record = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const text = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const count = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined;

/** Read field by field: it came from outside, and what it lacks is left out. */
function readItem(item: RawItem): Known | null {
  const data = record(item.data);
  const repository = text(data.repository);
  if (repository === undefined) return null;
  const at = item.occurred_at;
  switch (item.kind) {
    case "pull_request": {
      const number = count(data.number);
      const head = record(data.head);
      const branch = text(head.ref);
      const sha = text(head.sha);
      if (number === undefined || branch === undefined || sha === undefined) return null;
      const url = PULL_ADDRESS.exec(text(data.html_url) ?? "")?.[1]?.toLowerCase();
      const title = text(data.title) ?? "";
      return {
        type: "pull",
        repository,
        number,
        title,
        words: queryTerms(title),
        state:
          text(data.merged_at) !== undefined
            ? "merged"
            : data.state !== "open"
              ? "closed"
              : data.draft === true
                ? "open, draft"
                : "open",
        branch,
        sha,
        author: text(record(data.user).login),
        mine: list(data.me).includes("author"),
        url,
        closes: closedBy(text(data.body) ?? "", repository, url),
        asked: [
          ...list(data.requested_reviewers).flatMap((p) => text(record(p).login) ?? []),
          ...list(data.requested_teams).flatMap((t) => text(record(t).name) ?? []),
        ],
        at,
      };
    }
    case "review": {
      const number = count(data.pull_number);
      const verdict = text(data.state)?.toLowerCase();
      if (number === undefined || verdict === undefined || at === undefined) return null;
      const by = text(record(data.user).login) ?? "someone";
      return { type: "review", repository, number, by, verdict, at };
    }
    case "review.threads": {
      const number = count(data.pull_number);
      if (number === undefined) return null;
      const threads = list(data.threads).flatMap((t) => {
        const { path, by, outdated } = record(t);
        const where = text(path);
        if (where === undefined) return [];
        return [{ by: text(by) ?? "someone", path: where, outdated: outdated === true }];
      });
      return {
        type: "threads",
        repository,
        number,
        complete: data.complete !== false,
        threads,
        at,
      };
    }
    case "check.run": {
      const sha = text(data.head_sha);
      const result = runResult(text(data.status), text(data.conclusion));
      if (sha === undefined || result === null) return null;
      const name = text(data.name) ?? text(data.display_title) ?? "a run";
      // One workflow can run for the push and for the pull request.
      const key = JSON.stringify(["run", name, text(data.event)]);
      const checks = [{ key, name, result, order: count(data.id) ?? 0 }];
      return { type: "checks", repository, sha, checks, at };
    }
    case "check.status": {
      const sha = text(data.sha);
      if (sha === undefined) return null;
      const checks = list(data.statuses).flatMap((s) => {
        const name = text(record(s).context);
        const state = text(record(s).state);
        if (name === undefined || state === undefined) return [];
        const result: CheckResult =
          state === "success" ? "passed" : state === "pending" ? "running" : "failed";
        return [{ key: JSON.stringify(["status", name]), name, result, order: 0 }];
      });
      return { type: "checks", repository, sha, checks, at };
    }
    default:
      return null;
  }
}

/** Null for a run that was skipped: it says nothing. */
function runResult(status: string | undefined, conclusion: string | undefined): CheckResult | null {
  if (status !== "completed") return status === "action_required" ? "needs action" : "running";
  switch (conclusion) {
    case "success":
    case "neutral":
      return "passed";
    case "skipped":
      return null;
    case "action_required":
      return "needs action";
    case "cancelled":
    case "stale":
      return "cancelled";
    default:
      return "failed";
  }
}
