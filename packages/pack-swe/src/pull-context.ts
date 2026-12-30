import {
  type ConnectedItems,
  type ContextProvider,
  type ContextSubject,
  factRef,
  oneLine,
  type ProvidedFact,
  referencesOf,
} from "@deskos/core";
import { branchMatcher } from "./git-context.ts";
import {
  CHECK_RESULTS,
  ISSUE_ADDRESS,
  type Known,
  latestChecks,
  listed,
  moment,
  PULL_ADDRESS,
  type Pull,
  PullItems,
  same,
} from "./pull-items.ts";

const MAX_PULLS = 3;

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
  readonly #pulls: PullItems;

  /** Follows the items for as long as the feature that made them available is loaded. */
  constructor(items: ConnectedItems) {
    this.#items = items;
    this.#pulls = new PullItems(items);
  }

  watch(changed: () => void): () => void {
    return this.#items.subscribe(() => changed());
  }

  async collect(subject: ContextSubject, signal: AbortSignal): Promise<ProvidedFact[]> {
    const link = linker(subject);
    const { words } = referencesOf(subject);
    const found: { connector: string; id: string; pull: Pull; linked: boolean }[] = [];
    const known = new Map<string, ReadonlyMap<string, Known>>();
    for await (const [connector, all] of this.#pulls.read(signal)) {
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
  const checks = latestChecks(pull, all);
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
