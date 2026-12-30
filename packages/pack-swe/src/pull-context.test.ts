import {
  type ConnectedItems,
  type ContextSubject,
  connectedItems,
  type RawItem,
  SyncedItemStore,
  workItemSchema,
} from "@deskos/core";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { PullRequestContextProvider } from "./pull-context.ts";

const cleanups: (() => unknown)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const signal = new AbortController().signal;
const at = (minute: number) => new Date(Date.UTC(2026, 11, 30, 9, minute)).toISOString();
const SITE = "https://github.com";
const REPO = "octo/garden";

function pull(number: number, fields: Record<string, unknown> = {}, minute = number): RawItem {
  const { repository = REPO, branch = `topic-${number}`, ...rest } = fields;
  return {
    source_id: `pull:${repository}:${number}`,
    kind: "pull_request",
    occurred_at: at(minute),
    data: {
      repository,
      number,
      title: `Pull ${number}`,
      state: "open",
      draft: false,
      merged_at: null,
      body: null,
      html_url: `${SITE}/${repository}/pull/${number}`,
      user: { login: "me" },
      head: { ref: branch, sha: `sha${number}` },
      ...rest,
    },
  };
}
const review = (id: number, number: number, login: string | null, state: string, minute = id) => ({
  source_id: `review:${id}`,
  kind: "review",
  occurred_at: at(minute),
  data: { repository: REPO, pull_number: number, user: login && { login }, state },
});
const run = (id: number, sha: string, name: string, result: string, event = "push"): RawItem => ({
  source_id: `run:${id}`,
  kind: "check.run",
  occurred_at: at(id),
  data: {
    repository: REPO,
    id,
    name,
    event,
    head_sha: sha,
    ...(result === "running"
      ? { status: "in_progress", conclusion: null }
      : { status: "completed", conclusion: result }),
  },
});

const threads = (number: number, of: unknown, fields = {}): RawItem => ({
  source_id: `threads:${REPO}#${number}`,
  kind: "review.threads",
  occurred_at: at(40),
  data: {
    repository: REPO,
    pull_number: number,
    complete: true,
    threads: of,
    comments: [{ thread: 0, by: "kim", text: "Leaks at night" }],
    ...fields,
  },
});

function subject(title: string, fields: Record<string, unknown> = {}, body = ""): ContextSubject {
  const item = workItemSchema.parse({
    id: "w1",
    type: "work-item",
    title,
    created_at: at(0),
    updated_at: at(0),
    ...fields,
  });
  return { id: "w1", title, status: item.status, path: "Work/w1.md", item, body };
}

async function setup(stored: RawItem[]) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const store = new SyncedItemStore({
    internalDir: t.dir,
    workspaceId: "ws",
    clock: new FakeClock(),
  });
  await store.store("gh", stored);
  const connectors = [{ id: "gh", kind: "vcs" }];
  const items = connectedItems(store, { describing: () => connectors });
  let lists = 0;
  const counted: ConnectedItems = {
    ...items,
    list: (id) => {
      lists++;
      return items.list(id);
    },
  };
  const provider = new PullRequestContextProvider(counted);
  const facts = (s: ContextSubject) => provider.collect(s, signal);
  return { store, connectors, provider, facts, lists: () => lists };
}

const link = (number: number, more = "") => `${SITE}/${REPO}/pull/${number}${more}`;
const values = (facts: { label: string; value: string }[]) =>
  facts.map((f) => `${f.label}: ${f.value}`);

describe("which pull requests are the work item's", () => {
  it.each([
    ["its address in the text", {}, `See ${link(1, "/files#diff-1")}.`],
    ["its address in other letter case", { links: [`${SITE}/Octo/Garden/pull/1`] }, ""],
    ["its id", { source: "gh", source_ref: `pull:${REPO}:1` }, ""],
    ["the issue it closes", { links: [`${SITE}/${REPO}/issues/40`] }, ""],
    ["the issue it closes elsewhere", { links: [`${SITE}/octo/pond/issues/41`] }, ""],
    ["an issue it closes by address", { links: [`${SITE}/octo/lake/issues/42`] }, ""],
    ["its branch in the text", {}, "On feature/ponds now"],
  ])("finds one by %s", async (_, fields, body) => {
    const s = await setup([
      pull(1, {
        branch: "feature/ponds",
        body: `Fixes #40, closes octo/pond#41. Resolves: ${SITE}/octo/lake/issues/42`,
      }),
      pull(2, { body: "Like #40, see octo/pond#41" }),
      pull(11, { body: "Fixes #400" }),
    ]);
    expect(await s.facts(subject("Something", fields, body))).toEqual([
      {
        label: "Linked pull request",
        value: "#1 Pull 1: open",
        source_ref: `item:gh/pull:${REPO}:1`,
        observed_at: at(1),
      },
    ]);
  });

  it("goes by an issue's number in the branch only in the issue's own repository", async () => {
    const s = await setup([
      pull(1, { branch: "40-ponds" }),
      pull(2, { branch: "40-ponds", repository: "octo/other" }),
    ]);
    const item = subject("Something", { links: [`${SITE}/${REPO}/issues/40`] });
    expect(values(await s.facts(item))).toEqual(["Linked pull request: #1 Pull 1: open"]);
  });

  it("takes every word of the title for related, and nothing less", async () => {
    const s = await setup([
      pull(1, { title: "Clean the pond filter" }),
      pull(2, { title: "Clean the roof" }),
    ]);
    expect(values(await s.facts(subject("Clean pond filter")))).toEqual([
      "Related pull request: #1 Clean the pond filter: open",
    ]);
    expect(await s.facts(subject("Pond"))).toEqual([]);
  });

  it("tells three at most: linked, then open, then the latest", async () => {
    const title = "Clean pond filter";
    const s = await setup([
      pull(1, { title, state: "closed", merged_at: at(1) }),
      pull(2, { title, draft: true }),
      pull(3, { title, state: "closed" }),
      pull(4, { state: "closed" }),
      pull(5, { title }),
    ]);
    expect(values(await s.facts(subject(title, { links: [link(4)] })))).toEqual([
      "Linked pull request: #4 Pull 4: closed",
      `Related pull request: #5 ${title}: open`,
      `Related pull request: #2 ${title}: open, draft`,
    ]);
    expect(values(await s.facts(subject("Other", { links: [link(1)] })))).toEqual([
      `Linked pull request: #1 ${title}: merged`,
    ]);
  });

  it("tells of a pull request once when two connectors read its repository", async () => {
    const s = await setup([pull(1)]);
    await s.store.store("gh2", [pull(1)]);
    s.connectors.push({ id: "gh2", kind: "vcs" });
    expect(await s.facts(subject("X", { links: [link(1)] }))).toHaveLength(1);
  });
});

describe("reviews and checks", () => {
  const item = subject("X", { links: [link(1)] });

  it("gives each reviewer's last verdict, and who is still asked", async () => {
    const s = await setup([
      pull(1, { requested_reviewers: [{ login: "ana" }], requested_teams: [{ name: "Growers" }] }),
      review(10, 1, "kim", "CHANGES_REQUESTED"),
      review(11, 1, "kim", "APPROVED"),
      review(12, 1, "kim", "COMMENTED"),
      review(13, 1, "sam", "CHANGES_REQUESTED"),
      review(14, 1, "lee", "COMMENTED"),
      review(15, 1, "max", "DISMISSED"),
      review(16, 1, "me", "COMMENTED"),
      review(17, 2, "zoe", "APPROVED"),
    ]);
    expect((await s.facts(item))[1]).toEqual({
      label: "Reviews of #1",
      value:
        "changes requested by sam; approved by kim; commented on by lee; waiting for ana, Growers",
      source_ref: "item:gh/review:13",
      observed_at: at(13),
      blocking: true,
      next: "Make the changes asked for on #1",
    });
  });

  it("says what is in the way and what to do, for one that is the item's", async () => {
    const marks = async (stored: RawItem[], it = item) =>
      (await (await setup(stored)).facts(it)).slice(1).map((f) => [f.blocking, f.next]);
    const waited = { requested_reviewers: [{ login: "sam" }] };
    const wanted = review(13, 1, "sam", "CHANGES_REQUESTED");
    // Asked again after the changes: now the reviewer is waited for.
    expect(await marks([pull(1, waited), wanted])).toEqual([[true, undefined]]);
    expect(await marks([pull(1, waited)])).toEqual([[true, undefined]]);
    expect(await marks([pull(1), review(13, 1, "sam", "APPROVED")])).toEqual([
      [undefined, undefined],
    ]);
    const failed = run(20, "sha1", "Build", "failure");
    expect(await marks([pull(1), failed])).toEqual([[true, "See to the checks of #1"]]);
    expect(await marks([pull(1), run(20, "sha1", "Build", "running")])).toEqual([
      [undefined, undefined],
    ]);
    // Only alike in its words.
    const comments = threads(1, [{ path: "pump.ts", by: "kim" }]);
    expect(
      await marks(
        [pull(1, { title: "Clean filter" }), wanted, failed, comments],
        subject("Clean filter"),
      ),
    ).toEqual(Array(3).fill([undefined, undefined]));
  });

  it("gives the checks of the newest commit, the latest of each, the worst first", async () => {
    const s = await setup([
      pull(1),
      run(20, "sha1", "Build", "failure"),
      run(21, "sha1", "Build", "success"),
      run(22, "sha1", "Lint", "failure"),
      run(23, "sha1", "Lint", "success", "pull_request"),
      run(24, "sha1", "Slow", "running"),
      run(25, "sha1", "Never", "skipped"),
      run(26, "old", "Build", "failure"),
      {
        source_id: "status:1",
        kind: "check.status",
        occurred_at: at(27),
        data: {
          repository: "Octo/Garden",
          sha: "sha1",
          statuses: [
            { context: "preview", state: "success" },
            { context: "scan", state: "error" },
          ],
        },
      },
    ]);
    const facts = await s.facts(item);
    expect(facts).toHaveLength(2);
    expect(facts[1]).toMatchObject({ label: "Checks of #1", observed_at: at(27) });
    expect(facts[1]?.value).toMatch(
      /^2 failed \((Lint, scan|scan, Lint)\), 1 running \(Slow\), 3 passed$/,
    );
    expect(facts[1]?.source_ref).toMatch(/^item:gh\/(run:22|status:1)$/);
  });

  it("gives the comments nobody resolved: how many, whose, and where, not what they say", async () => {
    const s = await setup([
      pull(1),
      threads(1, [
        { path: "old.ts", by: "ana", outdated: true },
        { path: "pump.ts", by: "kim", outdated: false },
        { path: "pump.ts", by: "kim", outdated: false },
        { path: "pipe.ts", by: null },
        { by: "nowhere" },
      ]),
      threads(2, [{ path: "other.ts", by: "zoe" }]),
    ]);
    expect((await s.facts(item)).slice(1)).toEqual([
      {
        label: "Unresolved comments of #1",
        value:
          "4 (kim on pump.ts, someone on pipe.ts, ana on old.ts), 1 on code that changed since",
        source_ref: `item:gh/threads:${REPO}#1`,
        observed_at: at(40),
        next: "Go through the unresolved comments of #1",
      },
    ]);
    await s.store.store("gh", [threads(1, [{ path: "pump.ts", by: "kim" }], { complete: false })]);
    expect((await s.facts(item))[1]?.value).toBe("at least 1 (kim on pump.ts)");
    // All resolved: the connector takes the item back.
    await s.store.store("gh", [threads(1, [], { status: "deleted" })]);
    expect(await s.facts(item)).toHaveLength(1);
  });

  it("says none of this about one that is no longer open", async () => {
    const s = await setup([
      pull(1, { state: "closed" }),
      review(10, 1, "kim", "APPROVED"),
      run(20, "sha1", "Build", "failure"),
      threads(1, [{ path: "pump.ts", by: "kim" }]),
    ]);
    expect(await s.facts(item)).toHaveLength(1);
  });
});

describe("following the items", () => {
  const item = subject("X", { links: [link(1)] });

  it("reads everything once, then only what changed", async () => {
    const s = await setup([pull(1)]);
    let calls = 0;
    const stop = s.provider.watch(() => calls++);
    expect(await s.facts(item)).toHaveLength(1);
    await s.store.store("gh", [pull(1, { state: "closed" }), review(10, 1, "kim", "APPROVED")]);
    expect(values(await s.facts(item))).toEqual(["Linked pull request: #1 Pull 1: closed"]);
    expect([s.lists(), calls]).toEqual([1, 1]);

    await s.store.clear("gh");
    expect(await s.facts(item)).toEqual([]);
    expect([s.lists(), calls]).toEqual([2, 2]);
    stop();
    await s.store.store("gh", [pull(1)]);
    expect(calls).toBe(2);
    expect(await s.facts(item)).toHaveLength(1);
  });

  it("forgets a connector that may no longer be read", async () => {
    const s = await setup([pull(1)]);
    expect(await s.facts(item)).toHaveLength(1);
    s.connectors.pop();
    expect(await s.facts(item)).toEqual([]);
  });

  it("leaves out what it cannot read", async () => {
    const s = await setup([
      pull(1),
      pull(2, { head: null }),
      { source_id: "x", kind: "pull_request", data: null },
      threads(1, "all of them"),
      { source_id: "y", kind: "review", data: { repository: REPO, state: 4 } },
      {
        source_id: "z",
        kind: "check.status",
        data: { repository: REPO, sha: "sha1", statuses: 1 },
      },
    ]);
    expect(await s.facts(item)).toHaveLength(1);
  });
});
