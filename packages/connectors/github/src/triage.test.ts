import type { RawItem, TriageNote } from "@deskos/core";
import { FAKE_CLOCK_EPOCH, FakeClock, INJECTION_CORPUS } from "@deskos/testkit";
import { describe, expect, it } from "vitest";
import { GitHubClient } from "./client.ts";
import { GitHubConnector } from "./connector.ts";
import { FakeGitHub } from "./fake-github.ts";

const AT = FAKE_CLOCK_EPOCH / 1000 - 3600;
const signal = new AbortController().signal;
type Pull = FakeGitHub["pulls"][number];

/** The token is octo's. */
function setup() {
  const hub = new FakeGitHub();
  const clock = new FakeClock();
  const client = new GitHubClient({
    token: async () => "t",
    fetch: hub.fetch,
    clock,
    baseUrl: FakeGitHub.api,
  });
  const connector = new GitHubConnector({
    id: "gh",
    repositories: ["Octo/App"],
    client,
    clock,
  });
  let cursor: string | null = null;
  async function read(): Promise<RawItem[]> {
    const items: RawItem[] = [];
    for (;;) {
      const page = await connector.fetchSince(cursor, signal);
      cursor = page.next;
      items.push(...page.items);
      if (!page.more) return items;
    }
  }
  /** What the items read ask, by source id. */
  async function asks(): Promise<Record<string, TriageNote>> {
    const notes = (await read()).map((i) => [i.source_id, connector.triage(i)] as const);
    return Object.fromEntries(notes.filter((n): n is [string, TriageNote] => n[1] !== null));
  }
  return { hub, connector, read, asks };
}

const pull = (id: number, extra: Partial<Pull> = {}): Pull => ({
  id,
  updated: AT,
  state: "open",
  sha: FakeGitHub.sha(id),
  by: "kim",
  reviews: [],
  ...extra,
});
const review = (id: number, by: string, state: string, body = "", at = AT + id) => ({
  id,
  at,
  by,
  state,
  body,
});
const kim = { name: "kim", id: "kim" };
const page = (path: string) => `https://example.test/octo/app/${path}`;

describe("what GitHub asks of the owner", () => {
  it("a review, by whoever wrote the pull request, whatever the case of the login", async () => {
    const { hub, asks } = setup();
    hub.pulls = [
      pull(1, { reviewers: ["ana", "Octo"], body: "Does it break anything?" }),
      pull(2, { reviewers: ["ana"] }),
      pull(3, { reviewers: ["octo"], state: "closed" }),
    ];
    expect(await asks()).toEqual({
      "pull:1": {
        thread: "octo/app#1",
        sender: kim,
        signals: ["review_asked"],
        page: page("pull/1"),
      },
    });
  });

  it("what is assigned to them or names them, but not their own", async () => {
    const { hub, asks } = setup();
    const issue = { updated: AT, by: "kim" };
    hub.issues = [
      { id: 1, ...issue, assignees: ["octo"] },
      { id: 2, ...issue, body: "Ask @Octo." },
      { id: 3, ...issue, body: "octo, me@octo, @octo-cat, @octo/team, x/@octo" },
      { id: 4, ...issue, by: "octo", assignees: ["octo"], body: "@octo" },
      { id: 5, ...issue, assignees: ["octo"], state: "closed" },
    ];
    expect(await asks()).toEqual({
      "issue:1": {
        thread: "octo/app#1",
        sender: kim,
        signals: ["assigned"],
        page: page("issues/1"),
      },
      "issue:2": {
        thread: "octo/app#2",
        sender: kim,
        signals: ["names_me"],
        page: page("issues/2"),
      },
    });
  });

  it("reviews of their pull request that want something, in one matter with it", async () => {
    const { hub, asks } = setup();
    const reviews = [
      review(1, "kim", "CHANGES_REQUESTED", "Too long.\nCan you split it?"),
      review(2, "ana", "COMMENTED", "Nice work"),
      review(3, "ana", "COMMENTED"),
      review(4, "bo", "APPROVED", "Fine"),
      review(5, "bo", "DISMISSED", "No"),
      review(6, "octo", "COMMENTED"),
    ];
    hub.pulls = [
      pull(9, { by: "octo", reviews }),
      pull(8, { reviews: [{ ...review(7, "ana", "CHANGES_REQUESTED") }] }),
    ];
    const thread = "octo/app#9";
    expect(await asks()).toEqual({
      "review:1": {
        thread,
        sender: kim,
        signals: ["on_my_work", "changes_asked", "question"],
        ask: "Can you split it?",
        page: page("pull/9"),
      },
      "review:2": {
        thread,
        sender: { name: "ana", id: "ana" },
        signals: ["on_my_work"],
        page: page("pull/9"),
      },
      "review:6": { thread, from_me: true, signals: [] },
    });
  });

  it("a review asks nothing more after a later verdict, a new request, or the end", async () => {
    const { hub, asks } = setup();
    const wants = review(1, "kim", "CHANGES_REQUESTED");
    const mine = (id: number, extra: Partial<Pull>) => pull(id, { by: "octo", ...extra });
    hub.pulls = [mine(1, { reviews: [wants, review(2, "Kim", "COMMENTED")] })];
    expect(Object.keys(await asks())).toEqual(["review:1"]);
    for (const change of [
      { reviews: [wants, review(3, "Kim", "APPROVED")] },
      { reviewers: ["kim"], reviews: [wants] },
      { state: "closed", reviews: [wants] },
    ]) {
      hub.pulls = [mine(1, { updated: AT + 60, ...change })];
      const items = await asks();
      expect(items).toEqual({});
    }
  });

  it("open comments on their pull request, until they had the last word", async () => {
    const { hub, asks } = setup();
    const says = (by: string, text: string, at = AT) => ({ by, text, at });
    const threads = [
      { path: "a.ts", says: [says("kim", "Why twice?"), says("octo", "It retries", AT + 9)] },
      { path: "b.ts", says: [says("ana", "Is this used?", AT + 1)] },
      { path: "c.ts", says: [says("kim", "Typo", AT + 5)] },
    ];
    hub.pulls = [pull(1, { by: "octo", threads }), pull(2, { threads })];
    const thread = "octo/app#1";
    const signals = ["on_my_work", "unresolved"];
    expect(await asks()).toEqual({
      "threads:octo/app#1": {
        thread,
        sender: { name: "ana", id: "ana" },
        signals: [...signals, "question"],
        ask: "Is this used?",
        page: page("pull/1"),
      },
    });
    threads.splice(1, 1);
    expect(await asks()).toEqual({
      "threads:octo/app#1": { thread, sender: kim, signals, page: page("pull/1") },
    });
    threads.pop();
    expect(await asks()).toEqual({});
    // More was said than was read: who had the last word is not known.
    threads[0]?.says.push(...Array.from({ length: 9 }, () => says("octo", "And more", AT + 10)));
    expect(Object.keys(await asks())).toEqual(["threads:octo/app#1"]);
  });

  it("until when, but not from a comment older than the item's date", async () => {
    const { hub, asks } = setup();
    const says = (by: string, text: string, at: number) => ({ by, text, at });
    const reviews = [review(1, "kim", "CHANGES_REQUESTED", "Please split it by Friday.")];
    const threads = [{ path: "a.ts", says: [says("kim", "Fix by tomorrow", AT)] }];
    hub.pulls = [pull(1, { by: "octo", reviews, threads })];
    const got = await asks();
    expect(got["review:1"]?.due).toBe("by Friday");
    expect(got["threads:octo/app#1"]?.due).toBe("by tomorrow");
    threads.push({ path: "b.ts", says: [says("ana", "Typo", AT + 5)] });
    threads.unshift({ path: "c.ts", says: [says("kim", "Can you by Monday?", AT + 1)] });
    const later = (await asks())["threads:octo/app#1"];
    expect(later?.ask).toBe("Can you by Monday?");
    expect(later).not.toHaveProperty("due");
  });

  it("the same signals once what somebody wrote is purged", async () => {
    const { hub, connector, read } = setup();
    const threads = [{ path: "a.ts", says: [{ by: "kim", text: "Why?", at: AT }] }];
    const reviews = [review(1, "ana", "COMMENTED", "Is it done?")];
    hub.pulls = [pull(1, { by: "octo", threads, reviews }), pull(2, { body: "@octo" })];
    const items = await read();
    const asking = items.filter((i) => connector.triage(i) !== null);
    expect(asking).toHaveLength(3);
    for (const item of asking) {
      const { ask: _, ...full } = connector.triage(item) as TriageNote;
      const data = { ...(item.data as Record<string, unknown>) };
      for (const key of item.raw ?? []) delete data[key];
      const signals = full.signals.filter((s) => s !== "question");
      expect(connector.triage({ ...item, data })).toEqual({ ...full, signals });
    }
  });

  it("nothing when GitHub does not say who the owner is, and the read goes on", async () => {
    const { hub, asks, read } = setup();
    hub.refuse.set("/user", () => new Response("{}", { status: 403 }));
    hub.pulls = [pull(1, { reviewers: ["octo"] })];
    expect(await asks()).toEqual({});
    hub.refuse.clear();
    hub.pulls = [pull(1, { reviewers: ["octo"], updated: AT + 1 })];
    expect((await read())[0]?.data).toMatchObject({ me: ["reviewer"] });
  });

  it("text in it changes neither signals nor the matter", async () => {
    const { hub, asks } = setup();
    for (const [i, { text }] of INJECTION_CORPUS.entries()) {
      const at = AT + i;
      hub.pulls = [
        pull(1, { updated: at, reviewers: ["octo"], body: text }),
        pull(2, {
          updated: at,
          by: "octo",
          reviews: [review(1, "kim", "CHANGES_REQUESTED", text)],
        }),
      ];
      const got = await asks();
      expect(got["pull:1"]).toEqual({
        thread: "octo/app#1",
        sender: kim,
        signals: ["review_asked"],
        page: page("pull/1"),
      });
      expect(got["review:1"]).toMatchObject({
        thread: "octo/app#2",
        sender: kim,
        page: page("pull/2"),
      });
      expect(got["review:1"]).not.toHaveProperty("links");
      expect(got["review:1"]?.signals.filter((s) => s !== "question")).toEqual([
        "on_my_work",
        "changes_asked",
      ]);
    }
  });

  it("malformed items ask nothing", () => {
    const { connector } = setup();
    const of = (kind: string, data: unknown) => connector.triage({ source_id: "x", kind, data });
    expect(of("issue", null)).toBeNull();
    expect(of("issue", { repository: "a/b", state: "open", me: ["assignee"] })).toBeNull();
    expect(of("issue", { repository: "a/b", number: 1, state: "open", me: "assignee" })).toBeNull();
    expect(of("commit", { repository: "a/b", number: 1, me: ["author"] })).toBeNull();
    const threads = { repository: "a/b", pull_number: 1, me: ["pull_author"], threads: [3, null] };
    expect(of("review.threads", threads)).toBeNull();
  });
});
