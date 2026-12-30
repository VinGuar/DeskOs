import {
  type ConnectedItems,
  type ContextProvider,
  type ContextSubject,
  factRef,
  KeyedLock,
  oneLine,
  type ProvidedFact,
  queryTerms,
  type RawItem,
  referencesOf,
} from "@deskos/core";
import { branchMatcher } from "./git-context.ts";

const MAX_PULLS = 3;
const MAX_NAMED = 5;

/** What is kept of each item, so that a question does not read every file again. */
interface Pull {
  type: "pull";
  repository: string;
  number: number;
  title: string;
  words: readonly string[];
  state: "open" | "open, draft" | "merged" | "closed";
  branch: string;
  sha: string;
  author: string | undefined;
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
type Known = Pull | Review | Checks | Threads;

/** In the order they are told. */
const CHECK_RESULTS = ["failed", "needs action", "cancelled", "running", "passed"] as const;
type CheckResult = (typeof CHECK_RESULTS)[number];

interface Entry {
  known: Map<string, Known>;
  /** Source ids to read again before the next answer. */
  dirty: Set<string> | "all";
}

/**
 * Pull requests about the work item, from the workspace's code hosts: how each
 * stands, and for an open one the reviewers' verdicts, which of their comments
 * nobody resolved, and how its checks are. Never what a comment says: that has
 * a retention period. Design: DECISIONS.md "Connected items for packs (M5-T01,
 * part 2b)" and "Unresolved review comments (M5-T01, part 2b-2)".
 */
export class PullRequestContextProvider implements ContextProvider {
  readonly label = "Pull requests";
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

  watch(changed: () => void): () => void {
    return this.#items.subscribe(() => changed());
  }

  async collect(subject: ContextSubject, signal: AbortSignal): Promise<ProvidedFact[]> {
    const connectors = this.#items.connectors("vcs");
    for (const id of this.#entries.keys()) if (!connectors.includes(id)) this.#entries.delete(id);

    const link = linker(subject);
    const { words } = referencesOf(subject);
    const found: { connector: string; id: string; pull: Pull; linked: boolean }[] = [];
    const known = new Map<string, ReadonlyMap<string, Known>>();
    for (const connector of connectors) {
      const all = await this.#ready(connector);
      signal.throwIfAborted();
      known.set(connector, all);
      for (const [sourceId, pull] of all) {
        if (pull.type !== "pull") continue;
        const id = `${connector}/${sourceId}`;
        const linked = link(id, pull);
        if (linked || (words.length > 0 && words.every((w) => pull.words.includes(w))))
          found.push({ connector, id, pull, linked });
      }
    }
    const open = (p: Pull) => p.state.startsWith("open");
    found.sort(
      (a, b) =>
        Number(b.linked) - Number(a.linked) ||
        Number(open(b.pull)) - Number(open(a.pull)) ||
        moment(b.pull.at) - moment(a.pull.at),
    );

    const facts: ProvidedFact[] = [];
    // Two connectors may read one repository.
    const told = new Set<string>();
    for (const { connector, id, pull, linked } of found) {
      const name = `${pull.repository.toLowerCase()}#${pull.number}`;
      if (told.has(name)) continue;
      if (told.size >= MAX_PULLS) break;
      told.add(name);
      facts.push({
        label: linked ? "Linked pull request" : "Related pull request",
        value: `#${pull.number} ${oneLine(pull.title) || "(no title)"}: ${pull.state}`,
        source_ref: factRef("item", id),
        ...(pull.at === undefined ? {} : { observed_at: pull.at }),
      });
      if (!open(pull)) continue;
      const all = known.get(connector) as ReadonlyMap<string, Known>;
      const ref = (sourceId: string) => factRef("item", `${connector}/${sourceId}`);
      const about = [
        ...reviewFact(pull, all, ref),
        ...threadsFact(pull, all, ref),
        ...checksFact(pull, all, ref),
      ];
      // What to do is told only for one that is surely the item's.
      facts.push(...(linked ? about : about.map(({ blocking, next, ...fact }) => fact)));
    }
    return facts;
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

/**
 * Whether a pull request is the item's: the item names it, it says it closes
 * the item's issue, or its branch is the item's.
 */
function linker(subject: ContextSubject): (id: string, pull: Pull) => boolean {
  const refs = referencesOf(subject);
  const pulls = new Set(refs.links.flatMap((l) => PULL_ADDRESS.exec(l)?.[1]?.toLowerCase() ?? []));
  // The item's own issues, not every one its text mentions.
  const issues = referencesOf({ ...subject, body: "" }).links.flatMap(
    (l) => ISSUE_ADDRESS.exec(l)?.[1]?.toLowerCase() ?? [],
  );
  const matchers = new Map<string, (branch: string) => boolean>();
  return (id, pull) => {
    if (refs.ids.includes(id)) return true;
    if (pull.url !== undefined && pulls.has(pull.url)) return true;
    if (issues.some((i) => pull.closes.includes(i))) return true;
    let own = matchers.get(pull.repository);
    if (!own) {
      own = branchMatcher(subject, pull.repository);
      matchers.set(pull.repository, own);
    }
    return own(pull.branch);
  };
}

/** The thing itself, also when the address goes on to one of its pages or comments. */
const PULL_ADDRESS = /^(https:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/\d{1,9})(?:[/?#]|$)/i;
const ISSUE_ADDRESS = /^(https:\/\/[^/]+\/[^/]+\/[^/]+\/issues\/\d{1,9})(?:[/?#]|$)/i;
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

/** The last verdict of each reviewer. A comment does not take one back, a dismissal does. */
function reviewFact(
  pull: Pull,
  all: ReadonlyMap<string, Known>,
  ref: (sourceId: string) => string,
): ProvidedFact[] {
  const reviews = [...all]
    .flatMap(([id, r]) =>
      r.type === "review" && same(r, pull) && r.number === pull.number ? [{ id, ...r }] : [],
    )
    // An author's answers to comments are reviews too.
    .filter((r) => r.by !== pull.author)
    .sort((a, b) => moment(a.at) - moment(b.at));
  const last = new Map<string, (typeof reviews)[number]>();
  for (const r of reviews) {
    if (r.verdict !== "commented" || !last.has(r.by)) last.set(r.by, r);
  }
  const given = [...last.values()].reverse();
  const by = (verdict: string) => given.filter((r) => r.verdict === verdict);
  const parts = [
    ["changes requested by", by("changes_requested").map((r) => r.by)],
    ["approved by", by("approved").map((r) => r.by)],
    ["commented on by", by("commented").map((r) => r.by)],
    ["waiting for", pull.asked],
  ] as const;
  const value = parts
    .filter(([, names]) => names.length > 0)
    .map(([what, names]) => `${what} ${listed(names)}`)
    .join("; ");
  if (value === "") return [];
  const shown = by("changes_requested")[0] ?? by("approved")[0] ?? by("commented")[0];
  const at = shown?.at ?? pull.at;
  // Who asked for changes and was asked for a review again is waited for.
  const wanted = by("changes_requested").some((r) => !pull.asked.includes(r.by));
  const standing = wanted
    ? { blocking: true, next: `Make the changes asked for on #${pull.number}` }
    : by("changes_requested").length > 0 || pull.asked.length > 0
      ? { blocking: true }
      : {};
  return [
    {
      label: `Reviews of #${pull.number}`,
      value,
      ...(shown === undefined ? {} : { source_ref: ref(shown.id) }),
      ...(at === undefined ? {} : { observed_at: at }),
      ...standing,
    },
  ];
}

/** Nothing when the source says nothing: it may also have refused to tell. */
function threadsFact(
  pull: Pull,
  all: ReadonlyMap<string, Known>,
  ref: (sourceId: string) => string,
): ProvidedFact[] {
  for (const [id, item] of all) {
    if (item.type !== "threads" || item.number !== pull.number || !same(item, pull)) continue;
    const { threads, complete, at } = item;
    if (threads.length === 0) continue;
    // What still stands on the current code first.
    const ordered = [...threads].sort((a, b) => Number(a.outdated) - Number(b.outdated));
    const places = [...new Set(ordered.map((t) => `${t.by} on ${t.path}`))];
    const outdated = threads.filter((t) => t.outdated).length;
    return [
      {
        label: `Unresolved comments of #${pull.number}`,
        value: `${complete ? "" : "at least "}${threads.length} (${listed(places)})${
          outdated > 0 ? `, ${outdated} on code that changed since` : ""
        }`,
        source_ref: ref(id),
        ...(at === undefined ? {} : { observed_at: at }),
        next: `Go through the unresolved comments of #${pull.number}`,
      },
    ];
  }
  return [];
}

/** Checks of the newest commit only: older ones say nothing about what would be merged. */
function checksFact(
  pull: Pull,
  all: ReadonlyMap<string, Known>,
  ref: (sourceId: string) => string,
): ProvidedFact[] {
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
  const checks = [...latest.values()];
  const groups = CHECK_RESULTS.map((result) => ({
    result,
    of: checks.filter((c) => c.result === result),
  })).filter((g) => g.of.length > 0);
  const worst = groups[0]?.of[0];
  if (!worst) return [];
  const newest = checks
    .flatMap((c) => c.at ?? [])
    .reduce<string | undefined>((a, b) => (moment(a) >= moment(b) ? a : b), undefined);
  return [
    {
      label: `Checks of #${pull.number}`,
      value: groups
        .map(({ result, of }) =>
          result === "passed"
            ? `${of.length} passed`
            : `${of.length} ${result} (${listed(of.map((c) => c.name))})`,
        )
        .join(", "),
      source_ref: ref(worst.id),
      ...(newest === undefined ? {} : { observed_at: newest }),
      ...(worst.result === "failed" || worst.result === "needs action"
        ? { blocking: true, next: `See to the checks of #${pull.number}` }
        : {}),
    },
  ];
}

const same = (a: { repository: string }, b: { repository: string }): boolean =>
  a.repository.toLowerCase() === b.repository.toLowerCase();

const moment = (at: string | undefined): number => (at === undefined ? 0 : Date.parse(at) || 0);

function listed(names: readonly string[]): string {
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
