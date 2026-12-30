import { fetchPageSchema, isRemoval, type RawItem, validateConnector } from "@deskos/core";
import { FAKE_CLOCK_EPOCH, FakeClock } from "@deskos/testkit";
import { describe, expect, it } from "vitest";
import { GitHubClient, GitHubFailure } from "./client.ts";
import { GitHubConnector } from "./connector.ts";
import { decodeCursor, encodeCursor, fingerprint, MAX_PAGE_LINK, RESOURCES } from "./cursor.ts";
import { FakeGitHub } from "./fake-github.ts";

const NOW = FAKE_CLOCK_EPOCH / 1000;
const HOUR = 3600;
const DAY = 24 * HOUR;
const sha = FakeGitHub.sha;
const signal = new AbortController().signal;
const status =
  (code: number, headers = {}) =>
  () =>
    new Response("{}", { status: code, headers });

function setup(repositories = ["octo/app"]) {
  const hub = new FakeGitHub();
  const clock = new FakeClock();
  const client = new GitHubClient({
    token: async () => "t",
    fetch: hub.fetch,
    clock,
    baseUrl: FakeGitHub.api,
  });
  const connector = new GitHubConnector({ id: "gh", repositories, client, clock });
  /** Calls until the round ends, passing every page through the host's own check. */
  async function round(cursor: string | null) {
    const items: RawItem[] = [];
    let next = cursor;
    for (let calls = 1; calls < 200; calls++) {
      const page = fetchPageSchema.parse(await connector.fetchSince(next, signal));
      items.push(...page.items);
      next = page.next;
      if (!page.more) return { items, next, calls, ids: ids(items) };
    }
    throw new Error("the round never ended");
  }
  return { hub, clock, connector, round };
}

const ids = (items: RawItem[]) => [...new Set(items.map((i) => i.source_id))].sort();
const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
const pull = (id: number, updated: number, extra = {}) => ({
  id,
  updated,
  state: "open",
  sha: sha(id),
  reviews: [],
  ...extra,
});

describe("GitHubConnector", () => {
  it("is a vcs connector and checks its repositories", () => {
    const { connector } = setup();
    expect(() => validateConnector(connector)).not.toThrow();
    expect(connector).toMatchObject({ kind: "vcs", provider: "github" });
    expect(() => setup([])).toThrow(/at least one/);
    expect(() => setup(["../user"])).toThrow(/owner\/name/);
    expect(() => setup(range(21).map((n) => `octo/app${n}`))).toThrow(/at most 20/);
  });

  it("hands over every kind of item once, then nothing until something changes", async () => {
    const { hub, round } = setup(["Octo/App"]);
    const at = NOW - HOUR;
    const reviews = [
      { id: 5, at },
      { id: 6, at: null },
    ];
    hub.pulls = [pull(1, at, { reviews }), pull(2, at - 1)];
    hub.issues = [
      { id: 1, updated: at, pull: true },
      { id: 3, updated: at },
    ];
    hub.commits = [{ n: 7, at }];
    hub.runs = [{ id: 8, created: at, updated: at + 60, status: "completed" }];
    hub.statuses.set(sha(1), { state: "success", at });
    hub.deployments = [{ id: 9, created: at, states: ["in_progress", "success"] }];
    const [reviewed] = hub.pulls;
    if (reviewed) reviewed.threads = [{ path: "a.ts", says: [{ by: "kim", text: "Why?", at }] }];

    const first = await round(null);
    // What somebody wrote goes after the retention period. Runs and deployments are made by machines.
    expect(first.items.map((i) => i.raw ?? null)).toEqual([
      ["body"],
      ["body"],
      ["body"],
      ["body"],
      null,
      null,
      null,
      null,
      ["comments"],
      null,
    ]);
    expect(first.items.map((i) => [i.kind, i.source_id])).toEqual([
      ["pull_request", "pull:1"],
      ["review", "review:5"],
      ["pull_request", "pull:2"],
      ["issue", "issue:3"],
      ["commit", `commit:octo/app:${sha(7)}`],
      ["check.run", "run:8"],
      ["check.status", `status:octo/app:${sha(1)}`],
      ["deployment", "deployment:9"],
      ["review.threads", "threads:octo/app#1"],
      ["review.threads", "threads:octo/app#2"],
    ]);
    expect(first.items[1]?.data).toMatchObject({ repository: "Octo/App", pull_number: 1, id: 5 });
    expect(first.items[7]?.data).toMatchObject({ status: { state: "success" } });
    expect(first.items[5]?.occurred_at).toBe("2025-12-31T23:01:00Z");

    // The newest second is read again and may repeat once, then it is recognized.
    const second = await round(first.next);
    expect(first.ids).toEqual(expect.arrayContaining(second.ids));
    const third = await round(second.next);
    expect(third).toMatchObject({ items: [], next: second.next, calls: 1 });

    hub.statuses.set(sha(1), { state: "failure", at: at + 5 });
    hub.commits.unshift({ n: 10, at: at + 5 });
    const fourth = await round(third.next);
    expect(fourth.ids).toEqual([
      `commit:octo/app:${sha(7)}`,
      `commit:octo/app:${sha(10)}`,
      `status:octo/app:${sha(1)}`,
    ]);
  });

  it("pages through pulls, and one updated meanwhile arrives next round", async () => {
    const { hub, round } = setup();
    hub.pulls = range(50).map((n) => pull(n, NOW - n * 60));
    let asked = 0;
    hub.before = (path) => {
      // Between page 1 and 2, the oldest one jumps to the top.
      if (path.endsWith("/pulls") && ++asked === 2) hub.pulls[49] = pull(50, NOW);
    };
    const first = await round(null);
    expect(first.calls).toBeGreaterThan(2);
    const second = await round(first.next);
    const pulls = (items: RawItem[]) => items.filter((i) => i.kind === "pull_request");
    expect(ids(pulls([...first.items, ...second.items]))).toEqual(ids(range(50).map(asPull)));
    expect(second.ids).toContain("pull:50");
    expect(pulls(second.items).length).toBeLessThan(5);
  });

  it("loses no issue when issues change between pages, nor when many share one second", async () => {
    const { hub, round } = setup();
    hub.pageSize = 3;
    const same = NOW - 30 * 60;
    hub.issues = range(20).map((n) => ({
      id: n,
      updated: n > 5 && n < 15 ? same : NOW - HOUR + n + (n >= 15 ? HOUR / 2 : 0),
    }));
    let asked = 0;
    hub.before = (path) => {
      // Moves to the end, so every later one shifts up a place.
      const issue = hub.issues[0];
      if (path.endsWith("/issues") && ++asked === 2 && issue) issue.updated = NOW - 1;
    };
    const { ids: got } = await round(null);
    expect(got).toEqual(ids(range(20).map((n) => ({ ...asPull(n), source_id: `issue:${n}` }))));
  });

  it("finds commits pushed long after they were made, and ignores clocks that run ahead", async () => {
    const { hub, round } = setup();
    hub.commits = [{ n: 1, at: NOW + 30 * DAY }];
    const first = await round(null);
    hub.commits = [{ n: 2, at: NOW - 2 * DAY }, ...hub.commits];
    expect((await round(first.next)).ids).toContain(`commit:octo/app:${sha(2)}`);
  });

  it("walks a long history of commits to the end", async () => {
    const { hub, round } = setup();
    hub.pageSize = 4;
    hub.commits = range(10).map((n) => ({ n, at: NOW - n * HOUR }));
    const first = await round(null);
    expect(first.ids).toHaveLength(10);
    expect((await round(first.next)).items).toEqual([]);
  });

  it("asks again for unfinished runs and deployments until they finish or three days pass", async () => {
    const { hub, clock, round } = setup();
    hub.runs = [
      { id: 1, created: NOW - 2 * HOUR, updated: NOW - 2 * HOUR, status: "in_progress" },
      { id: 2, created: NOW - HOUR, updated: NOW - HOUR, status: "completed" },
    ];
    hub.deployments = [
      { id: 1, created: NOW - 2 * HOUR, states: [] },
      { id: 2, created: NOW - HOUR, states: ["success"] },
    ];
    const first = await round(null);
    Object.assign(hub.runs[0] ?? {}, { status: "completed", updated: NOW });
    hub.deployments[0]?.states.push("failure");
    const second = await round(first.next);
    const find = (id: string) => second.items.find((i) => i.source_id === id)?.data;
    expect(find("run:1")).toMatchObject({ status: "completed" });
    expect(find("deployment:1")).toMatchObject({ status: { state: "failure" } });

    hub.runs.push({ id: 3, created: NOW, updated: NOW, status: "waiting" });
    hub.runs.push({ id: 4, created: NOW + 4 * DAY, updated: NOW + 4 * DAY, status: "completed" });
    await clock.tick(5 * DAY * 1000);
    const third = await round(second.next);
    expect(third.ids).toContain("run:3");
    expect((await round(third.next)).ids).toEqual(["run:4"]);
  });

  it("picks up a run started again, which keeps its id and the time it was made", async () => {
    const { hub, clock, round } = setup();
    hub.runs = [{ id: 8, created: NOW - HOUR, updated: NOW - HOUR, status: "completed" }];
    const first = await round(null);
    await clock.tick(HOUR * 1000);
    hub.runs.push({ id: 9, created: NOW, updated: NOW, status: "completed" });
    const second = await round(first.next);
    expect(second.ids).toContain("run:9");
    await clock.tick(HOUR * 1000);
    Object.assign(hub.runs[0] ?? {}, { status: "in_progress", updated: NOW + HOUR });
    const third = await round(second.next);
    const again = third.items.find((i) => i.source_id === "run:8");
    expect(again?.data).toMatchObject({ status: "in_progress" });
  });

  it("goes back 90 days at first, 14 for runs", async () => {
    const { hub, round } = setup();
    hub.pulls = [pull(1, NOW - 89 * DAY), pull(2, NOW - 91 * DAY)];
    hub.issues = [{ id: 1, updated: NOW - 91 * DAY }];
    hub.runs = [{ id: 1, created: NOW - 15 * DAY, updated: NOW - 15 * DAY, status: "completed" }];
    const { items } = await round(null);
    expect(ids(items.filter((i) => !isRemoval(i)))).toEqual(["pull:1"]);
  });
});

describe("unresolved review comments", () => {
  const at = NOW - HOUR;
  const says = (by: string | null, text: string, more = {}) => ({ by, text, at, ...more });
  const threadsOf = (items: RawItem[]) => items.filter((i) => i.kind === "review.threads");

  it("are one item per open pull request, without resolved ones and drafts", async () => {
    const { hub, round } = setup(["Octo/App"]);
    hub.pulls = [
      pull(1, at, {
        threads: [
          { path: "a.ts", says: [says("kim", "Why?"), says("octo", "Because", { at: at + 5 })] },
          { path: "b.ts", resolved: true, says: [says("kim", "Typo")] },
          { path: "c.ts", outdated: true, says: [says(null, "Hm")] },
          { path: "d.ts", says: [says("octo", "Not sent", { pending: true })] },
        ],
      }),
    ];
    const [got] = threadsOf((await round(null)).items);
    expect(got).toEqual({
      source_id: "threads:octo/app#1",
      kind: "review.threads",
      occurred_at: new Date((at + 5) * 1000).toISOString(),
      raw: ["comments"],
      data: {
        repository: "Octo/App",
        pull_number: 1,
        html_url: "https://example.test/Octo/App/pull/1",
        complete: true,
        threads: [
          expect.objectContaining({ path: "a.ts", line: 14, outdated: false, by: "kim", count: 2 }),
          expect.objectContaining({ path: "c.ts", line: null, outdated: true, by: null, count: 1 }),
        ],
        comments: [
          expect.objectContaining({ thread: 0, by: "kim", text: "Why?" }),
          expect.objectContaining({ thread: 0, by: "octo", text: "Because" }),
          expect.objectContaining({ thread: 1, by: null, text: "Hm" }),
        ],
      },
    });
    // Purging `comments` must leave nothing somebody wrote.
    expect(JSON.stringify((got?.data as { threads?: unknown } | undefined)?.threads)).not.toMatch(
      /Why|Hm/,
    );
  });

  it("notice a thread resolved without its pull request changing, and one closed", async () => {
    const { hub, round } = setup();
    const thread = { path: "a.ts", resolved: false, says: [says("kim", "Why?")] };
    hub.pulls = [pull(1, at, { threads: [thread] })];
    const first = await round(null);
    expect(threadsOf(first.items).map(isRemoval)).toEqual([false]);
    const second = await round(first.next);
    expect(threadsOf(second.items)).toEqual([]);
    thread.resolved = true;
    const third = await round(second.next);
    expect(threadsOf(third.items).map(isRemoval)).toEqual([true]);
    thread.resolved = false;
    const fourth = await round(third.next);
    expect(threadsOf(fourth.items).map(isRemoval)).toEqual([false]);
    Object.assign(hub.pulls[0] ?? {}, { state: "closed" });
    expect(threadsOf((await round(fourth.next)).items).map(isRemoval)).toEqual([true]);
  });

  it("read on when there are many, and say so when some were left out", async () => {
    const { hub, round } = setup();
    hub.pageSize = 2;
    const threads = (n: number) =>
      range(n).map((i) => ({ path: `${i}.ts`, says: [says("kim", `No ${i}`)] }));
    hub.pulls = [pull(1, at, { threads: threads(5) }), pull(2, at - 1, { threads: threads(40) })];
    const data = threadsOf((await round(null)).items).map(
      (i) => i.data as { complete: boolean; threads: unknown[]; comments: { text: string }[] },
    );
    expect(data.map((d) => [d.complete, d.threads.length])).toEqual([
      [true, 5],
      // Ten more answers in a round: two went to the first one.
      [false, 18],
    ]);
    expect(data[0]?.comments.map((c) => c.text)).toEqual(range(5).map((i) => `No ${i}`));
  });

  it.each([
    ["no permission", () => Response.json({ data: null, errors: [{ type: "FORBIDDEN" }] })],
    ["a query that took too long", status(502)],
    ["its own limit", status(403, { "x-ratelimit-remaining": "0" })],
  ])("mean no such items, never a failed sync: %s", async (_, answer) => {
    const { hub, connector, round } = setup();
    hub.issues = [{ id: 3, updated: at }];
    hub.refuse.set("/graphql", answer);
    const first = await round(null);
    expect(first.ids).toEqual(["issue:3"]);
    expect(await connector.health(signal)).toMatchObject({
      status: "degraded",
      message: expect.stringContaining("1 of 7 listings, first threads of octo/app"),
    });
    expect((await round(first.next)).items.length).toBeLessThan(2);
  });
});

describe("GitHubConnector failures", () => {
  it("reads on past a listing it may not read, says so, and catches up later", async () => {
    const { hub, connector, round } = setup();
    hub.issues = [{ id: 3, updated: NOW - HOUR }];
    hub.commits = [{ n: 7, at: NOW - HOUR }];
    hub.refuse.set("/issues", status(403));
    const first = await round(null);
    expect(first.ids).toEqual([`commit:octo/app:${sha(7)}`]);
    expect(await connector.health(signal)).toEqual({
      status: "degraded",
      message: expect.stringMatching(/1 of 7 listings, first issues of octo\/app: .*may not read/),
    });
    hub.refuse.clear();
    expect((await round(first.next)).ids).toEqual(["issue:3"]);
    expect(await connector.health(signal)).toEqual({ status: "ok" });
  });

  it("fails the read when nothing can be read, and reads again once something can", async () => {
    const { hub, connector, round } = setup();
    hub.issues = [{ id: 3, updated: NOW - HOUR }];
    for (const end of ["/pulls", "/issues", "/commits", "/runs", "/deployments", "/graphql"]) {
      hub.refuse.set(end, status(404));
    }
    // A sync that reads nothing at all is a failure, not an empty success.
    await expect(round(null)).rejects.toMatchObject({ status: "error", httpStatus: 404 });
    expect(await connector.health(signal)).toMatchObject({ status: "error" });
    hub.refuse.delete("/issues");
    expect((await round(null)).ids).toEqual(["issue:3"]);
  });

  it("fails the read when GitHub answers with something that is not its API", async () => {
    const { hub, round } = setup();
    for (const end of ["/pulls", "/issues", "/commits", "/runs", "/deployments", "/graphql"]) {
      hub.refuse.set(end, () => new Response("<html>Sign in to the network</html>"));
    }
    await expect(round(null)).rejects.toMatchObject({ status: "error", httpStatus: 200 });
  });

  it.each([
    ["unauthorized", status(401)],
    ["rate_limited", status(429, { "retry-after": "30" })],
    ["error", status(502)],
  ])("keeps what it has, then throws %s and resumes there", async (kind, answer) => {
    const { hub, clock, connector, round } = setup();
    hub.pulls = [pull(1, NOW - HOUR)];
    hub.commits = [{ n: 7, at: NOW - HOUR }];
    hub.refuse.set("/commits", answer);
    const page = await connector.fetchSince(null, signal);
    expect(page).toMatchObject({ more: true, items: [{ source_id: "pull:1" }] });
    const err = await connector.fetchSince(page.next, signal).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitHubFailure);
    expect(err).toMatchObject({ status: kind });
    hub.refuse.clear();
    await clock.tick(30_000);
    expect((await round(page.next)).ids).toEqual([
      `commit:octo/app:${sha(7)}`,
      "threads:octo/app#1",
    ]);
  });

  it("stops when aborted, without counting it against a listing", async () => {
    const { hub, connector } = setup();
    const stop = new AbortController();
    hub.before = (path) => path.endsWith("/issues") && stop.abort(new Error("enough"));
    hub.refuse.set("/issues", () => {
      throw new Error("socket closed");
    });
    await expect(connector.fetchSince(null, stop.signal)).rejects.toThrow("enough");
    expect(await connector.health(signal)).toEqual({ status: "ok" });
  });

  it("starts over from a cursor it cannot read", async () => {
    const { hub, round } = setup();
    hub.issues = [{ id: 3, updated: NOW - HOUR }];
    for (const cursor of ["", "{", "null", '{"v":2}', '{"v":1,"seen":{"x":1}}']) {
      expect((await round(cursor)).ids).toEqual(["issue:3"]);
    }
  });

  it("forgets a repository that is no longer configured", async () => {
    const both = await setup(["octo/app", "octo/lib"]);
    both.hub.issues = [{ id: 3, updated: NOW - HOUR }];
    const { next } = await both.round(null);
    expect(Object.keys(decodeCursor(next)?.seen ?? {})).toHaveLength(2);
    const one = await setup().round(next);
    expect(Object.keys(decodeCursor(one.next)?.seen ?? {})).toEqual([fingerprint("octo/app")]);
  });
});

it("a cursor for the most repositories fits the host's limit", () => {
  const seen = "zzzzzz.abcdefgh";
  const keys = range(20).map((n) => fingerprint(String(n)));
  const cursor = encodeCursor({
    v: 1,
    at: {
      repo: keys[0] ?? "",
      resource: "deployments",
      walk: { page: "x".repeat(MAX_PAGE_LINK), top: NOW, digest: "abcdefgh" },
    },
    seen: Object.fromEntries(
      keys.map((k) => [k, Object.fromEntries(RESOURCES.map((r) => [r.slice(0, 1), seen]))]),
    ),
  });
  expect(cursor.length).toBeLessThanOrEqual(4096);
  expect(decodeCursor(cursor)).not.toBeNull();
});

function asPull(n: number): RawItem {
  return { source_id: `pull:${n}`, kind: "pull_request", data: null };
}
