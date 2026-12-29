import path from "node:path";
import type { FetchPage, RawItem } from "@deskos/core";
import { AuditLog, ConnectorHost, ConnectorSync, SyncedItemStore } from "@deskos/core";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { GoogleClient } from "./client.ts";
import { FakeGmail } from "./fake-gmail.ts";
import { GmailConnector } from "./gmail.ts";

const signal = () => new AbortController().signal;
const names = (count: number, prefix = "m") => Array.from({ length: count }, (_, i) => prefix + i);

function setup() {
  const clock = new FakeClock();
  const google = new FakeGmail();
  const client = new GoogleClient({ token: async () => "t", fetch: google.fetch, clock });
  const connector = new GmailConnector({ id: "mail", client, clock });
  /** Calls until there is no more. */
  async function round(cursor: string | null) {
    const items: RawItem[] = [];
    let next = cursor;
    let calls = 0;
    for (let more = true; more; calls++) {
      expect(calls).toBeLessThan(50);
      const page = await connector.fetchSince(next, signal());
      items.push(...page.items);
      next = page.next;
      more = page.more;
    }
    return { items, ids: items.map(idOf), next, calls };
  }
  const asked = () => google.calls.map((c) => c.what);
  return { clock, google, connector, round, asked };
}

/** The id, with a mark when the item says the message is gone. */
function idOf(item: RawItem): string {
  const { id, status } = item.data as { id: string; status?: string };
  return status === "deleted" ? `-${id}` : id;
}

describe("GmailConnector", () => {
  it("lists the last 30 days first, then only what changed", async () => {
    const { google, round, clock, asked } = setup();
    google.add({ id: "a" });
    google.add({ id: "b" });
    const first = await round(null);
    expect(first.ids).toEqual(["b", "a"]);
    expect(asked()).toEqual(["profile", "messages", "b", "a", "history"]);
    expect(google.calls[1]?.query).toEqual({
      q: `after:${Math.floor(clock.now() / 1000) - 30 * 86_400}`,
      includeSpamTrash: "false",
      maxResults: "25",
    });
    expect(google.calls[2]?.query).toEqual({ format: "full" });

    expect((await round(first.next)).ids).toEqual([]);
    google.add({ id: "c" });
    google.label("a", ["INBOX", "STARRED"]);
    google.label("c", ["UNREAD"]);
    const second = await round(first.next);
    expect(second.items).toMatchObject([
      { data: { id: "c", labels: ["UNREAD"] } },
      { data: { id: "a", labels: ["INBOX", "STARRED"] } },
    ]);
    expect((await round(second.next)).ids).toEqual([]);
  });

  it("reports what is deleted, in the trash, or spam, without what it said", async () => {
    const { google, round } = setup();
    for (const id of ["a", "b", "c", "d"]) google.add({ id, snippet: "secret" });
    const { next } = await round(null);
    google.delete("a");
    google.label("b", ["TRASH"]);
    google.label("c", ["SPAM"]);
    google.label("d", ["STARRED"]);
    google.delete("d", { quietly: true });
    const { items, ids } = await round(next);
    expect(ids).toEqual(["-a", "-b", "-c", "-d"]);
    expect(items[1]).toEqual({
      source_id: "message:b",
      kind: "email.message",
      data: { id: "b", status: "deleted" },
    });
    google.label("b", ["INBOX"]);
    expect((await round(next)).ids).toContain("b");
  });

  it("leaves out drafts, and mail that vanishes while it is being listed", async () => {
    const { google, round } = setup();
    google.add({ id: "draft", labelIds: ["DRAFT"] });
    google.add({ id: "gone" });
    google.add({ id: "a" });
    google.refuse.set("gone", () => new Response("{}", { status: 404 }));
    const { ids, next } = await round(null);
    expect(ids).toEqual(["a"]);
    google.label("draft", ["DRAFT"]);
    expect((await round(next)).ids).toEqual([]);
  });

  it("lists page by page, and catches what arrives meanwhile", async () => {
    const { google, round, connector, asked } = setup();
    for (const id of names(60)) google.add({ id });
    const one = await connector.fetchSince(null, signal());
    expect(one).toMatchObject({ more: true });
    expect(one.items).toHaveLength(25);
    google.add({ id: "new" });
    const rest = await round(one.next);
    expect(new Set([...one.items.map(idOf), ...rest.ids])).toEqual(new Set([...names(60), "new"]));
    expect(asked().filter((w) => w === "profile")).toHaveLength(1);
  });

  it("stops a slow call and goes on from the message after the last", async () => {
    const { google, round, connector, clock } = setup();
    for (const id of ["a", "b", "c", "d"]) google.add({ id });
    google.refuse.set("c", () => {
      clock.advance(15_000);
      return undefined;
    });
    const one = await connector.fetchSince(null, signal());
    expect(one.items.map(idOf)).toEqual(["d", "c"]);
    expect(one.more).toBe(true);
    const two = await round(one.next);
    expect(two.ids).toEqual(["b", "a"]);

    for (const id of ["b", "c", "d"]) google.label(id, ["STARRED"]);
    const three = await connector.fetchSince(two.next, signal());
    expect(three.items.map(idOf)).toEqual(["b", "c"]);
    expect((await round(three.next)).ids).toEqual(["d"]);
  });

  it("passes over a message that keeps failing, after three tries", async () => {
    const { google, connector } = setup();
    for (const id of ["a", "b", "c"]) google.add({ id });
    google.refuse.set("b", () => new Response("{}", { status: 500 }));
    const seen: string[] = [];
    let next: string | null = null;
    for (let i = 0; i < 6 && !seen.includes("a"); i++) {
      const page: FetchPage | null = await connector.fetchSince(next, signal()).catch(() => null);
      if (page === null) continue;
      seen.push(...page.items.map(idOf));
      next = page.next;
    }
    expect(seen).toEqual(["c", "a"]);
    expect(await connector.health(signal())).toMatchObject({ status: "degraded" });
  });

  it("walks many changes over several calls, also when one change is about many messages", async () => {
    const { google, round } = setup();
    const { next } = await round(null);
    google.changesPerPage = 7;
    for (const id of names(30)) google.add({ id });
    const many = await round(next);
    expect(many.ids).toEqual(names(30));

    google.record("labelsAdded", names(3));
    google.record("labelsRemoved", names(30));
    const bulk = await round(many.next);
    expect(new Set(bulk.ids)).toEqual(new Set(names(30)));
    expect(bulk.calls).toBe(2);
    expect((await round(bulk.next)).ids).toEqual([]);
  });

  it("walks past empty pages of changes, but not forever", async () => {
    const { google, round } = setup();
    const { next } = await round(null);
    google.add({ id: "a" });
    const empty = (page: string) => Response.json({ historyId: "2000", nextPageToken: page });
    google.refuse.set("history", (q) => (q.has("pageToken") ? undefined : empty("page-0")));
    const { ids, next: after } = await round(next);
    expect(ids).toEqual(["a"]);
    expect(after).toBe('{"v":1,"h":"1007"}');
    google.refuse.set("history", () => empty("page-0"));
    await expect(round(next)).rejects.toThrow("only empty pages");
  });

  it("moves its place along in a quiet mailbox, and starts over when it is too old", async () => {
    const { google, round, asked } = setup();
    google.add({ id: "a" });
    const { next } = await round(null);
    google.refuse.set("history", () => Response.json({ historyId: "5000" }));
    expect((await round(next)).next).toBe('{"v":1,"h":"5000"}');
    google.refuse.clear();
    google.forgotten = 1007;
    google.add({ id: "b" });
    const before = asked().length;
    expect((await round(next)).ids).toEqual(["b", "a"]);
    expect(asked().slice(before)).toEqual(["history", "profile", "messages", "b", "a", "history"]);
  });

  it("starts a listing over once when Google refuses its page, then settles for less", async () => {
    const { google, round, connector } = setup();
    for (const id of names(30)) google.add({ id });
    let refusals = 0;
    google.refuse.set("messages", (q) => {
      if (!q.has("pageToken") || refusals++ > 0) return undefined;
      return new Response("{}", { status: 400 });
    });
    expect(new Set((await round(null)).ids)).toEqual(new Set(names(30)));
    expect(await connector.health(signal())).toEqual({ status: "ok" });

    google.refuse.set("messages", (q) =>
      q.has("pageToken") ? new Response("{}", { status: 400 }) : undefined,
    );
    const short = await round(null);
    expect(new Set(short.ids).size).toBe(25);
    expect(await connector.health(signal())).toMatchObject({ status: "degraded" });
    google.add({ id: "new" });
    expect((await round(short.next)).ids).toEqual(["new"]);
  });

  it("names its listings, which end only when every message was read", async () => {
    const { google, connector, clock } = setup();
    for (const id of names(30)) google.add({ id });
    const from = Math.floor(clock.now() / 1000) - 30 * 86_400;
    const listing = {
      prefix: "message:",
      mark: String(from),
      from: new Date((from + 3600) * 1000).toISOString(),
      to: new Date((from + 30 * 86_400 - 3600) * 1000).toISOString(),
    };
    const one = await connector.fetchSince(null, signal());
    expect(one.listings).toEqual([{ ...listing, first: true, last: false }]);
    const two = await connector.fetchSince(one.next, signal());
    expect(two.listings).toEqual([{ ...listing, first: false, last: true }]);
    google.add({ id: "new" });
    const three = await connector.fetchSince(two.next, signal());
    expect(three.listings).toBeUndefined();

    // The history lapses, and one message cannot be read in the listing that follows.
    google.forgotten = Number(JSON.parse(three.next as string).h);
    google.add({ id: "odd" });
    google.refuse.set("odd", () => Response.json({ id: 5 }));
    const ends: boolean[] = [];
    let page = three;
    do {
      page = await connector.fetchSince(page.next, signal());
      for (const l of page.listings ?? []) ends.push(l.last);
    } while (page.more);
    expect(ends.length).toBeGreaterThan(1);
    expect(ends).not.toContain(true);
  });

  it("skips a message it cannot read, and says so", async () => {
    const { google, round, connector } = setup();
    google.add({ id: "a" });
    google.add({ id: "odd" });
    google.refuse.set("odd", () => Response.json({ id: 5 }));
    const { ids, next } = await round(null);
    expect(ids).toEqual(["a"]);
    expect(await connector.health(signal())).toEqual({
      status: "degraded",
      message: "left out 1 message DeskOS could not read",
    });
    google.refuse.clear();
    google.label("odd", ["INBOX"]);
    expect((await round(next)).ids).toEqual(["odd"]);
    expect(await connector.health(signal())).toEqual({ status: "ok" });
  });

  it("hands over what it has before a failure, which the next call meets", async () => {
    const { google, round, connector, clock } = setup();
    for (const id of ["a", "b", "c"]) google.add({ id });
    const limit = { error: { errors: [{ reason: "userRateLimitExceeded" }] } };
    google.refuse.set("b", () => Response.json(limit, { status: 403 }));
    const one = await connector.fetchSince(null, signal());
    expect(one.items.map(idOf)).toEqual(["c"]);
    await expect(connector.fetchSince(one.next, signal())).rejects.toMatchObject({
      status: "rate_limited",
    });
    google.refuse.clear();
    clock.advance(60_000);
    expect((await round(one.next)).ids).toEqual(["b", "a"]);
    google.refuse.set("messages", () => new Response("{}", { status: 403 }));
    await expect(connector.fetchSince(null, signal())).rejects.toMatchObject({ httpStatus: 403 });
  });

  it("stops at once when the call is given up", async () => {
    const { google, connector } = setup();
    google.add({ id: "a" });
    google.add({ id: "b" });
    const controller = new AbortController();
    google.refuse.set("a", () => {
      controller.abort(new Error("enough"));
      throw new Error("aborted");
    });
    await expect(connector.fetchSince(null, controller.signal)).rejects.toThrow("enough");
  });

  it("starts over from a cursor it cannot read", async () => {
    const { google, round } = setup();
    google.add({ id: "a" });
    for (const cursor of ["nonsense", '{"v":2}', '{"v":1,"h":"x"}']) {
      expect((await round(cursor)).ids).toEqual(["a"]);
    }
  });
});

describe("Gmail through the sync engine", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const c of cleanups.splice(0)) c();
  });

  it("deletes mail that went while the history had lapsed, not older mail", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const internalDir = path.join(t.dir, ".deskos");
    const { google, connector, clock } = setup();
    const audit = new AuditLog({ internalDir, workspaceId: "ws", clock });
    const host = new ConnectorHost({ workspaceId: "ws", audit, clock });
    await host.add(connector);
    const items = new SyncedItemStore({ internalDir, workspaceId: "ws", clock });
    const sync = new ConnectorSync({ internalDir, host, items, clock });
    const ids = async () =>
      (await items.list("mail")).map((i) => (i.data as { id: string }).id).sort();
    const DAY = 86_400_000;
    const received = (daysAgo: number) => String(clock.now() - daysAgo * DAY);
    google.add({ id: "a", internalDate: received(5) });
    google.add({ id: "b", internalDate: received(3) });
    await sync.sync("mail");
    // Old mail can still come as a change, say when it is moved back to the inbox.
    google.add({ id: "old", internalDate: received(45) });
    await sync.sync("mail");
    expect(await ids()).toEqual(["a", "b", "old"]);
    // About a week later the history has lapsed; meanwhile b went and c came.
    clock.advance(8 * DAY);
    google.forgotten = Number(JSON.parse((await sync.state("mail"))?.cursor as string).h);
    google.delete("b", { quietly: true });
    google.add({ id: "c", internalDate: received(1) });
    expect(await sync.sync("mail")).toMatchObject({ outcome: "ok", removed: 1 });
    expect(await ids()).toEqual(["a", "c", "old"]);
  });
});
