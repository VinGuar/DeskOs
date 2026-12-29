import type { RawItem } from "@deskos/core";
import { FakeClock } from "@deskos/testkit";
import { describe, expect, it } from "vitest";
import { GoogleClient } from "./client.ts";
import { DriveConnector } from "./drive.ts";
import { DOC, FakeDrive, SLIDES } from "./fake-drive.ts";

const signal = () => new AbortController().signal;
const names = (count: number, prefix = "d") => Array.from({ length: count }, (_, i) => prefix + i);
const refusal = (status: number, reason: string) => () =>
  Response.json({ error: { errors: [{ reason }] } }, { status });

function setup() {
  const clock = new FakeClock();
  const google = new FakeDrive();
  const sent: { url: string; accept: string | null }[] = [];
  const client = new GoogleClient({
    token: async () => "t",
    fetch: (url, init) => {
      sent.push({ url, accept: new Headers(init.headers).get("accept") });
      return google.fetch(url, init);
    },
    clock,
  });
  const connector = new DriveConnector({ id: "docs", client, clock });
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
  return { clock, google, connector, round, asked, sent };
}

/** The id, with a mark when the item says the document is gone. */
function idOf(item: RawItem): string {
  const { id, status } = item.data as { id: string; status?: string };
  return status === "deleted" ? `-${id}` : id;
}

describe("DriveConnector", () => {
  it("loses no edit when a call stopped on a page whose order changed since", async () => {
    const { google, connector, round } = setup();
    for (const id of ["A", "B", "C"]) google.put({ id, text: `${id.toLowerCase()}1` });
    const { next } = await round(null);
    for (const id of ["A", "B", "C"]) google.put({ id, text: `${id.toLowerCase()}2` });
    google.refuse.set("C", () => new Response("", { status: 500 }));
    const one = await connector.fetchSince(next, signal());
    expect(one.items.map((i) => (i.data as { text: string }).text)).toEqual(["a2", "b2"]);
    google.refuse.delete("C");
    // B moves to the end of the changes, behind C.
    google.put({ id: "B", text: "b3" });
    const rest = await round(one.next);
    expect(rest.items.map((i) => (i.data as { text: string }).text)).toEqual(["c2", "b3"]);
  });

  it("lists documents of the last 90 days first, then only what changed", async () => {
    const { google, round, clock, asked, sent } = setup();
    google.put({ id: "a" });
    google.put({ id: "deck", mimeType: SLIDES });
    google.put({ id: "photo", mimeType: "image/png" });
    google.put({ id: "sheet", mimeType: "application/vnd.google-apps.spreadsheet" });
    const first = await round(null);
    expect(first.ids).toEqual(["deck", "a"]);
    expect(asked()).toEqual(["startPageToken", "files", "deck", "a", "changes"]);
    const since = new Date(clock.now() - 90 * 86_400_000).toISOString();
    expect(google.calls[1]?.query).toMatchObject({
      q: `(mimeType = '${DOC}' or mimeType = '${SLIDES}') and trashed = false and modifiedTime > '${since}'`,
      orderBy: "modifiedTime desc",
      pageSize: "25",
    });
    expect(sent[2]).toEqual({
      url: "https://www.googleapis.com/drive/v3/files/deck/export?mimeType=text%2Fplain",
      accept: "text/plain",
    });
    expect(sent[1]?.accept).toBe("application/json");

    expect((await round(first.next)).ids).toEqual([]);
    google.put({ id: "a", text: "newer" });
    google.put({ id: "photo" });
    google.put({ id: "b" });
    const second = await round(first.next);
    expect(second.items).toMatchObject([
      { data: { id: "a", text: "newer" } },
      { data: { id: "b" } },
    ]);
    expect((await round(second.next)).ids).toEqual([]);
  });

  it("hands over what a document says and who has to do with it", async () => {
    const { google, round } = setup();
    google.put({
      id: "a",
      name: "Launch\nplan\u200b",
      text: "\ufeffOne\r\n\r\n\r\n\r\nTwo\u202e  ",
      modifiedTime: "2026-12-01T10:00:00.000Z",
      webViewLink: "https://docs.google.com/document/d/a/edit",
      ownedByMe: false,
      owners: [{ displayName: "Sam", emailAddress: "sam@example.com" }],
      lastModifyingUser: { displayName: "Kim" },
    });
    google.put({ id: "b", webViewLink: "javascript:alert(1)", modifiedTime: "soon" });
    google.put({ id: "long", text: "x".repeat(100_001) });
    const { items } = await round(null);
    expect(items[2]).toEqual({
      source_id: "document:a",
      kind: "docs.document",
      raw: ["text"],
      occurred_at: "2026-12-01T10:00:00.000Z",
      data: {
        id: "a",
        type: "document",
        title: "Launch plan",
        link: "https://docs.google.com/document/d/a/edit",
        owned_by_me: false,
        owners: [{ email: "sam@example.com", name: "Sam" }],
        edited_by: { name: "Kim" },
        text: "One\n\nTwo",
      },
    });
    expect(items[1]).toEqual({
      source_id: "document:b",
      kind: "docs.document",
      raw: ["text"],
      data: {
        id: "b",
        type: "document",
        title: "b",
        owned_by_me: false,
        owners: [],
        text: "text of b",
      },
    });
    expect(items[0]?.data).toMatchObject({ text: "x".repeat(100_000), text_cut: true });
  });

  it("reports what is deleted, unshared, or in the trash, without what it said", async () => {
    const { google, round, asked } = setup();
    for (const id of ["a", "b", "c"]) google.put({ id });
    const { next } = await round(null);
    google.remove("a");
    google.put({ id: "b", trashed: true });
    google.put({ id: "c" });
    google.refuse.set("c", () => new Response("{}", { status: 404 }));
    google.change({ fileId: "team", changeType: "drive", removed: true });
    const before = asked().length;
    const { items, ids, next: after } = await round(next);
    expect(ids).toEqual(["-a", "-b", "-c"]);
    expect(asked().slice(before)).toEqual(["changes", "c"]);
    expect(items[1]).toEqual({
      source_id: "document:b",
      kind: "docs.document",
      data: { id: "b", status: "deleted" },
    });
    google.put({ id: "b", trashed: false });
    expect((await round(after)).ids).toEqual(["b"]);
  });

  it("lists page by page, and catches what is edited meanwhile", async () => {
    const { google, round, connector, asked } = setup();
    for (const id of names(60)) google.put({ id });
    const one = await connector.fetchSince(null, signal());
    expect(one).toMatchObject({ more: true });
    expect(one.items).toHaveLength(25);
    google.put({ id: "new" });
    const rest = await round(one.next);
    expect(new Set([...one.items.map(idOf), ...rest.ids])).toEqual(new Set([...names(60), "new"]));
    expect(asked().filter((w) => w === "startPageToken")).toHaveLength(1);
  });

  it("stops a slow call and goes on from the document after the last", async () => {
    const { google, round, connector, clock } = setup();
    for (const id of ["a", "b", "c", "d"]) google.put({ id });
    google.refuse.set("c", () => {
      clock.advance(15_000);
      return undefined;
    });
    const one = await connector.fetchSince(null, signal());
    expect(one.items.map(idOf)).toEqual(["d", "c"]);
    expect(one.more).toBe(true);
    const two = await round(one.next);
    expect(two.ids).toEqual(["b", "a"]);

    for (const id of ["b", "c", "d"]) google.put({ id });
    const three = await connector.fetchSince(two.next, signal());
    expect(three.items.map(idOf)).toEqual(["b", "c"]);
    expect((await round(three.next)).ids).toEqual(["d"]);
  });

  it("walks many changes over several calls", async () => {
    const { google, round } = setup();
    const { next } = await round(null);
    for (const id of names(60)) google.put({ id });
    const many = await round(next);
    expect(many.ids).toEqual(names(60));
    expect(many.calls).toBe(3);
    google.changesPerPage = 7;
    for (const id of names(30)) google.put({ id, mimeType: "image/png" });
    google.put({ id: "a" });
    expect((await round(many.next)).ids).toEqual(["a"]);
  });

  it("takes the later of two changes to one document on a page", async () => {
    const { google, round } = setup();
    const { next } = await round(null);
    const file = (name: string) => ({ id: "a", name, mimeType: DOC });
    google.put({ id: "a" });
    google.refuse.set("changes", () =>
      Response.json({
        changes: [
          { fileId: "a", file: file("old") },
          { fileId: "b", removed: true },
          { fileId: "a", file: file("new") },
          { fileId: "c" },
        ],
        newStartPageToken: "900",
      }),
    );
    const { items, ids, next: after } = await round(next);
    expect(ids).toEqual(["-b", "a"]);
    expect(items[1]?.data).toMatchObject({ title: "new" });
    expect(after).toBe('{"v":1,"t":"900"}');
  });

  it("hands over a document without its text when it cannot be had", async () => {
    const { google, round, connector, asked } = setup();
    google.put({ id: "locked", capabilities: { canDownload: false } });
    google.put({ id: "huge" });
    google.put({ id: "no" });
    google.put({ id: "a" });
    google.refuse.set("huge", refusal(403, "exportSizeLimitExceeded"));
    google.refuse.set("no", refusal(403, "insufficientFilePermissions"));
    const { items } = await round(null);
    expect(items.map((i) => i.data)).toMatchObject([
      { id: "a", text: "text of a" },
      { id: "no", text: "", unread: "refused" },
      { id: "huge", text: "", unread: "too_large" },
      { id: "locked", text: "", unread: "refused" },
    ]);
    expect(asked()).not.toContain("locked");
    expect(await connector.health(signal())).toEqual({ status: "ok" });
  });

  it("gives up on a document Google keeps failing on, and says so", async () => {
    const { google, round, connector } = setup();
    google.put({ id: "a" });
    google.put({ id: "odd" });
    google.refuse.set("odd", () => new Response("", { status: 500 }));
    for (let i = 0; i < 2; i++) {
      await expect(connector.fetchSince(null, signal())).rejects.toMatchObject({ httpStatus: 500 });
    }
    const { items, next } = await round(null);
    expect(items.map((i) => i.data)).toMatchObject([{ id: "odd", unread: "failed" }, { id: "a" }]);
    expect(await connector.health(signal())).toEqual({
      status: "degraded",
      message: "Google failed on the text of 1 document",
    });
    google.refuse.clear();
    google.put({ id: "odd" });
    expect((await round(next)).items).toMatchObject([{ data: { text: "text of odd" } }]);
    expect(await connector.health(signal())).toEqual({ status: "ok" });
  });

  it("hands over what it has before a failure, which the next call meets", async () => {
    const { google, round, connector, clock } = setup();
    for (const id of ["a", "b", "c"]) google.put({ id });
    google.refuse.set("b", refusal(403, "userRateLimitExceeded"));
    const one = await connector.fetchSince(null, signal());
    expect(one.items.map(idOf)).toEqual(["c"]);
    await expect(connector.fetchSince(one.next, signal())).rejects.toMatchObject({
      status: "rate_limited",
    });
    google.refuse.clear();
    clock.advance(60_000);
    expect((await round(one.next)).ids).toEqual(["b", "a"]);
  });

  it("starts a listing over once when Google refuses its page, then settles for less", async () => {
    const { google, round, connector } = setup();
    for (const id of names(30)) google.put({ id });
    const refusePages = (q: URLSearchParams) =>
      q.has("pageToken") ? new Response("{}", { status: 400 }) : undefined;
    let refusals = 0;
    google.refuse.set("files", (q) => (refusals++ > 1 ? undefined : refusePages(q)));
    expect(new Set((await round(null)).ids)).toEqual(new Set(names(30)));
    expect(await connector.health(signal())).toEqual({ status: "ok" });

    google.refuse.set("files", refusePages);
    const short = await round(null);
    expect(new Set(short.ids).size).toBe(25);
    expect(await connector.health(signal())).toMatchObject({
      status: "degraded",
      message: "some documents from before connecting could not be listed",
    });
    google.put({ id: "new" });
    expect((await round(short.next)).ids).toEqual(["new"]);
  });

  it("lists again when its place in the changes is refused, but not in circles", async () => {
    const { google, round, connector } = setup();
    google.put({ id: "a" });
    const { next } = await round(null);
    let refusals = 0;
    google.refuse.set("changes", () =>
      refusals++ > 0 ? undefined : new Response("{}", { status: 400 }),
    );
    expect((await round(next)).ids).toEqual(["a"]);
    google.refuse.set("changes", () => new Response("{}", { status: 400 }));
    await expect(round(next)).rejects.toMatchObject({ httpStatus: 400 });
    google.refuse.set("changes", () => Response.json({ changes: [] }));
    await expect(connector.fetchSince(next, signal())).rejects.toThrow("where its changes go on");
  });

  it("stops at once when the call is given up", async () => {
    const { google, connector } = setup();
    google.put({ id: "a" });
    google.put({ id: "b" });
    const controller = new AbortController();
    google.refuse.set("a", () => {
      controller.abort(new Error("enough"));
      throw new Error("aborted");
    });
    await expect(connector.fetchSince(null, controller.signal)).rejects.toThrow("enough");
  });

  it("starts over from a cursor it cannot read", async () => {
    const { google, round } = setup();
    google.put({ id: "a" });
    for (const cursor of ["nonsense", '{"v":2}', '{"v":1,"t":""}']) {
      expect((await round(cursor)).ids).toEqual(["a"]);
    }
  });
});
