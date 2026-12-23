import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type FetchPage, fetchPageSchema, type RawItem } from "@deskos/core";
import { FakeClock } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { GraphClient } from "./client.ts";
import { FakeOutlook } from "./fake-outlook.ts";
import { OutlookConnector } from "./outlook.ts";

const signal = () => new AbortController().signal;
const names = (count: number, prefix = "m") => Array.from({ length: count }, (_, i) => prefix + i);
const DAY = 86_400_000;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const clock = new FakeClock();
  const outlook = new FakeOutlook();
  const stateDir = mkdtempSync(path.join(tmpdir(), "deskos-outlook-"));
  dirs.push(stateDir);
  const make = () => {
    const client = new GraphClient({ token: async () => "t", fetch: outlook.fetch, clock });
    return new OutlookConnector({ id: "mail", client, stateDir, clock });
  };
  const connector = make();
  /** Received this long ago. */
  const add = (id: string, more: object = {}, ago = DAY) =>
    outlook.add({ id, receivedDateTime: new Date(clock.now() - ago).toISOString(), ...more });
  /** Calls until there is no more. */
  async function round(cursor: string | null, from = connector) {
    const items: RawItem[] = [];
    let next = cursor;
    let calls = 0;
    for (let more = true; more; calls++) {
      expect(calls).toBeLessThan(50);
      const page = fetchPageSchema.parse(await from.fetchSince(next, signal()));
      items.push(...page.items);
      next = page.next;
      more = page.more;
    }
    return { items, ids: items.map(idOf), next, calls };
  }
  const asked = () => outlook.calls.map((c) => c.what);
  return { clock, outlook, connector, make, add, round, asked, stateDir };
}

/** The id, with a mark when the item says the message is gone. */
function idOf(item: RawItem): string {
  const { id, status } = item.data as { id: string; status?: string };
  return status === "deleted" ? `-${id}` : id;
}

const ended = () => Response.json({ error: { code: "syncStateNotFound" } }, { status: 410 });
const FOLDERS = [
  "inbox",
  "sentitems",
  "deleteditems",
  "junkemail",
  "recoverableitemsdeletions",
  "archive",
];

describe("OutlookConnector", () => {
  it("lists the last 30 days of its folders first, then only what changed", async () => {
    const { outlook, round, add, asked, clock } = setup();
    add("old", {}, 31 * DAY);
    add("a");
    add("b", { isRead: false });
    add("s", { folder: "sentitems" });
    add("z", { folder: "archive" });
    add("junk", { folder: "junkemail" });
    const first = await round(null);
    expect(first.items).toMatchObject([
      { source_id: "message:b", kind: "email.message", data: { labels: ["INBOX", "UNREAD"] } },
      { data: { id: "a", labels: ["INBOX"] } },
      { data: { id: "s", labels: ["SENT"] } },
      { data: { id: "z", labels: [] } },
    ]);
    expect(asked()).toEqual([
      ...FOLDERS,
      ...["inbox?", "b", "a", "sentitems?", "s", "archive?", "z"],
    ]);
    const query = outlook.calls[6]?.url.searchParams;
    expect(query?.get("$filter")).toBe(
      `receivedDateTime ge ${new Date(clock.now() - 30 * DAY).toISOString()}`,
    );

    const before = asked().length;
    const quiet = await round(first.next);
    expect(quiet).toMatchObject({ ids: [], calls: 1 });
    expect(asked().slice(before)).toEqual(["inbox?", "sentitems?", "archive?"]);
    add("c");
    outlook.change("a", { isRead: false });
    const second = await round(quiet.next);
    expect(second.items).toMatchObject([
      { data: { id: "c" } },
      { data: { id: "a", labels: ["INBOX", "UNREAD"] } },
    ]);
    expect((await round(second.next)).ids).toEqual([]);
  });

  it("started over with another account, finds that one's folders", async () => {
    const { outlook, round, add } = setup();
    add("a");
    await round(null);
    outlook.account = "other";
    add("b");
    outlook.move("a", "deleteditems");
    const { items } = await round(null);
    expect(items).toMatchObject([{ data: { id: "b", labels: ["INBOX"] } }]);
  });

  it("asks for each message as text, with its headers", async () => {
    const { outlook, round, add } = setup();
    add("a/b");
    await round(null);
    const call = outlook.calls.find((c) => c.what === "a/b");
    expect(call?.url.pathname).toBe("/v1.0/me/messages/a%2Fb");
    expect(call?.url.searchParams.get("$select")?.split(",")).toEqual(
      expect.arrayContaining(["body", "parentFolderId", "internetMessageHeaders"]),
    );
    expect(call?.prefer).toBe('IdType="ImmutableId", outlook.body-content-type="text"');
  });

  it("tells moved mail from deleted mail, and says nothing about what is gone", async () => {
    const { outlook, round, add } = setup();
    for (const id of names(6)) add(id, { subject: "secret" });
    const { next } = await round(null);
    outlook.delete("m0");
    outlook.move("m1", "deleteditems");
    outlook.move("m2", "junkemail");
    outlook.move("m3", "recoverableitemsdeletions");
    outlook.move("m4", "projects");
    outlook.move("m5", "archive");
    const { items, ids, next: after } = await round(next);
    expect(ids).toEqual(["-m0", "-m1", "-m2", "-m3", "m4", "m5", "m5"]);
    expect(items[1]).toEqual({
      source_id: "message:m1",
      kind: "email.message",
      data: { id: "m1", status: "deleted" },
    });
    expect(items[4]).toMatchObject({ data: { labels: [], subject: "secret" } });
    outlook.move("m1", "inbox");
    expect((await round(after)).ids).toEqual(["m1"]);
  });

  it("passes over a message that keeps failing, after three tries", async () => {
    const { outlook, connector, add } = setup();
    for (const id of ["a", "b", "c"]) add(id);
    add("d", { hasAttachments: true });
    outlook.refuse.set("b", () => new Response("{}", { status: 500 }));
    outlook.refuse.set("attachments", () => new Response("{}", { status: 503 }));
    const seen = new Set<string>();
    let next: string | null = null;
    for (let i = 0; i < 10 && seen.size < 3; i++) {
      const page: FetchPage | null = await connector.fetchSince(next, signal()).catch(() => null);
      if (page === null) continue;
      for (const item of page.items) seen.add(idOf(item));
      next = page.next;
    }
    expect([...seen].sort()).toEqual(["a", "c", "d"]);
    expect(await connector.health(signal())).toMatchObject({ status: "degraded" });
  });

  it("leaves out drafts", async () => {
    const { round, add } = setup();
    add("draft", { isDraft: true });
    add("a");
    expect((await round(null)).ids).toEqual(["a"]);
  });

  it("goes on over many pages and calls, also after a restart, with a short cursor", async () => {
    const { outlook, connector, make, round, add } = setup();
    outlook.pageSize = 30;
    for (const id of names(70)) add(id);
    const one = await connector.fetchSince(null, signal());
    expect(one).toMatchObject({ more: true });
    expect(one.items).toHaveLength(24);
    expect(one.next?.length).toBeLessThan(100);
    add("new");
    const rest = await round(one.next, make());
    const ids = [...one.items.map(idOf), ...rest.ids];
    // New mail shifts the pages, so one message comes twice.
    expect([...new Set(ids)]).toEqual(names(70).reverse());
    expect((await round(rest.next)).ids).toEqual(["new"]);
  });

  it("gives the same again when the caller lost the last answer", async () => {
    const { connector, round, add, stateDir } = setup();
    for (const id of names(30)) add(id);
    const one = await connector.fetchSince(null, signal());
    const two = await connector.fetchSince(one.next, signal());
    expect(await connector.fetchSince(one.next, signal())).toEqual(two);
    expect(readdirSync(stateDir).length).toBeLessThanOrEqual(2);
    expect((await round(two.next)).ids).toEqual([]);
  });

  it("stops a slow call and goes on from there", async () => {
    const { outlook, connector, round, add, clock } = setup();
    for (const id of ["a", "b", "c"]) add(id);
    outlook.refuse.set("b", () => {
      clock.advance(15_000);
      return undefined;
    });
    const one = await connector.fetchSince(null, signal());
    expect(one.items.map(idOf)).toEqual(["c", "b"]);
    expect((await round(one.next)).ids).toEqual(["a"]);
  });

  it("does without an archive, but not without an inbox", async () => {
    const { outlook, round, add, asked, make } = setup();
    outlook.folders.delete("archive");
    outlook.folders.delete("recoverableitemsdeletions");
    add("a");
    expect((await round(null)).ids).toEqual(["a"]);
    expect(asked()).not.toContain("archive?");
    outlook.folders.delete("inbox");
    await expect(make().fetchSince(null, signal())).rejects.toMatchObject({ httpStatus: 404 });
  });

  it("does not take a passing failure for a missing archive", async () => {
    const { outlook, connector, round, add } = setup();
    add("z", { folder: "archive" });
    outlook.refuse.set("archive", () => new Response("", { status: 500 }));
    await expect(connector.fetchSince(null, signal())).rejects.toMatchObject({ httpStatus: 500 });
    outlook.refuse.clear();
    expect((await round(null)).ids).toEqual(["z"]);
  });

  it("lists a folder again when its link has ended, and leaves the others alone", async () => {
    const { outlook, connector, round, add } = setup();
    add("a");
    add("s", { folder: "sentitems" });
    const { next } = await round(null);
    add("b");
    outlook.refuse.set("inbox?", (url) =>
      url.searchParams.has("$deltatoken") ? ended() : undefined,
    );
    expect((await round(next)).ids).toEqual(["b", "a"]);
    expect(await connector.health(signal())).toEqual({ status: "ok" });
  });

  it("goes on with the other folders when a listing ends twice, and says so", async () => {
    const { outlook, connector, round, add } = setup();
    outlook.pageSize = 2;
    for (const id of names(3)) add(id);
    add("s", { folder: "sentitems" });
    outlook.refuse.set("inbox?", (url) =>
      url.searchParams.has("$skiptoken") ? ended() : undefined,
    );
    const short = await round(null);
    expect(short.ids).toEqual(["m2", "m1", "m2", "m1", "s"]);
    expect(await connector.health(signal())).toEqual({
      status: "degraded",
      message: "folders that could not be listed to the end: inbox",
    });
    outlook.refuse.clear();
    expect((await round(short.next)).ids).toEqual(["m2", "m1", "m0"]);
    expect(await connector.health(signal())).toEqual({ status: "ok" });
  });

  it("skips a message it cannot read, and says so", async () => {
    const { outlook, connector, round, add } = setup();
    add("a");
    add("odd");
    outlook.refuse.set("odd", () => Response.json({ id: 5 }));
    const { ids, next } = await round(null);
    expect(ids).toEqual(["a"]);
    expect(await connector.health(signal())).toEqual({
      status: "degraded",
      message: "messages DeskOS could not read or not in full: 1",
    });
    outlook.refuse.clear();
    outlook.change("odd", { isRead: false });
    expect((await round(next)).ids).toEqual(["odd"]);
    expect(await connector.health(signal())).toEqual({ status: "ok" });
  });

  it("names attached files, and hands the message over without them when it must", async () => {
    const { outlook, connector, round, add } = setup();
    const file = { name: "plan.pdf", contentType: "application/pdf", size: 10, contentBytes: "x" };
    add("a", { attachments: [file] });
    const attachments = [{ name: "plan.pdf", type: "application/pdf", size: 10 }];
    const { items, next } = await round(null);
    expect(items).toMatchObject([{ data: { id: "a", attachments } }]);
    const call = outlook.calls.find((c) => c.what === "attachments");
    expect(call?.url.searchParams.get("$select")).toBe("name,contentType,size");

    outlook.refuse.set("attachments", () => Response.json({ value: 1 }));
    outlook.change("a", {});
    const second = await round(next);
    expect(second.items).toMatchObject([{ data: { id: "a", attachments: [] } }]);
    expect(await connector.health(signal())).toMatchObject({ status: "degraded" });
    outlook.refuse.set("attachments", () => new Response("", { status: 404 }));
    outlook.change("a", {});
    expect((await round(second.next)).ids).toEqual(["-a"]);
  });

  it("hands over what it has before a failure, which the next call meets", async () => {
    const { outlook, connector, round, add, clock } = setup();
    for (const id of ["a", "b", "c"]) add(id);
    outlook.refuse.set("b", () => new Response("", { status: 429 }));
    const one = await connector.fetchSince(null, signal());
    expect(one.items.map(idOf)).toEqual(["c"]);
    await expect(connector.fetchSince(one.next, signal())).rejects.toMatchObject({
      status: "rate_limited",
    });
    outlook.refuse.clear();
    clock.advance(60_000);
    expect((await round(one.next)).ids).toEqual(["b", "a"]);
  });

  it("stops at once when the call is given up", async () => {
    const { outlook, connector, add } = setup();
    add("a");
    const controller = new AbortController();
    outlook.refuse.set("a", () => {
      controller.abort(new Error("enough"));
      throw new Error("aborted");
    });
    await expect(connector.fetchSince(null, controller.signal)).rejects.toThrow("enough");
  });

  it("starts over from a cursor it cannot read or has no file for", async () => {
    const { round, add } = setup();
    add("a");
    const unknown = JSON.stringify({ v: 1, seen: "0".repeat(32) });
    for (const cursor of ["nonsense", '{"v":2}', unknown]) {
      expect((await round(cursor)).ids).toEqual(["a"]);
    }
  });
});
