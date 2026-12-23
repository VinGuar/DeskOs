import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fetchPageSchema, type RawItem } from "@deskos/core";
import { FakeClock } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { GraphClient } from "./client.ts";
import { FakeOutlookCalendar } from "./fake-outlook-calendar.ts";
import { OutlookCalendarConnector } from "./outlook-calendar.ts";

const signal = () => new AbortController().signal;
const names = (count: number) => Array.from({ length: count }, (_, i) => `e${i}`);
const DAY = 86_400_000;
const HOUR = 3_600_000;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const clock = new FakeClock();
  const outlook = new FakeOutlookCalendar();
  const stateDir = mkdtempSync(path.join(tmpdir(), "deskos-outlook-calendar-"));
  dirs.push(stateDir);
  const make = () => {
    const client = new GraphClient({ token: async () => "t", fetch: outlook.fetch, clock });
    return new OutlookCalendarConnector({ id: "cal", client, stateDir, clock });
  };
  const connector = make();
  const zero = clock.now();
  /** An hour long, this many days from the start of the test. */
  const put = (id: string, days = 1, more: object = {}) =>
    outlook.put({ id, from: zero + days * DAY, to: zero + days * DAY + HOUR, ...more });
  /** Calls until there is no more. */
  async function round(cursor: string | null, connectorNow = connector) {
    const items: RawItem[] = [];
    let next = cursor;
    let calls = 0;
    for (let more = true; more; calls++) {
      expect(calls).toBeLessThan(50);
      const page = fetchPageSchema.parse(await connectorNow.fetchSince(next, signal()));
      items.push(...page.items);
      next = page.next;
      more = page.more;
    }
    return { items, ids: items.map(idOf), next, calls };
  }
  const asked = () => outlook.calls.map((c) => c.what);
  return { clock, outlook, connector, make, put, round, asked };
}

/** The id, with a mark when the item says the event is gone. */
function idOf(item: RawItem): string {
  const { id, status } = item.data as { id: string; status?: string };
  return status === "cancelled" ? `-${id}` : id;
}

const ended = () => Response.json({ error: { code: "syncStateNotFound" } }, { status: 410 });
const when = (param: string, answer: () => Response) => (url: URL) =>
  url.searchParams.has(param) ? answer() : undefined;

describe("OutlookCalendarConnector", () => {
  it("started over with another account, reads that one's calendar", async () => {
    const { outlook, round, put } = setup();
    put("a");
    const [before] = (await round(null)).items;
    outlook.calendar = { id: "c2", name: "Other", owner: { address: "you@example.com" } };
    const [after] = (await round(null)).items;
    expect(JSON.stringify(before?.data)).toContain('"c1"');
    expect(JSON.stringify(after?.data)).toContain('"c2"');
    expect(JSON.stringify(after?.data)).not.toContain('"c1"');
  });

  it("lists its window first, then only what changed", async () => {
    const { outlook, round, put, asked, clock } = setup();
    put("old", -31);
    put("a", 1, { subject: "Standup" });
    put("b", 2);
    put("far", 181);
    const first = await round(null);
    expect(first.items).toMatchObject([
      { source_id: "event:a", kind: "calendar.event", data: { id: "a", summary: "Standup" } },
      { data: { id: "b" } },
    ]);
    expect(asked()).toEqual(["calendar", "changes", "list"]);
    const range = {
      startDateTime: new Date(clock.now() - 30 * DAY).toISOString(),
      endDateTime: new Date(clock.now() + 180 * DAY).toISOString(),
    };
    const [, changes, list] = outlook.calls;
    expect(Object.fromEntries(changes?.url.searchParams ?? [])).toEqual(range);
    expect(Object.fromEntries(list?.url.searchParams ?? [])).toMatchObject({
      ...range,
      $top: "50",
      $select: expect.stringContaining("seriesMasterId"),
    });
    expect(list?.prefer).toBe('IdType="ImmutableId", outlook.body-content-type="text"');

    const quiet = await round(first.next);
    expect(quiet).toMatchObject({ ids: [], calls: 1 });
    expect(asked().slice(3)).toEqual(["changes"]);
    put("c", 3);
    put("a", 1, { subject: "Standup, moved" });
    const second = await round(quiet.next);
    expect(second.items).toMatchObject([
      { data: { id: "a", summary: "Standup, moved" } },
      { data: { id: "c" } },
    ]);
    expect((await round(second.next)).ids).toEqual([]);
  });

  it("does not repeat an event of which only the time of the change is new", async () => {
    const { round, put } = setup();
    put("a", 1, { lastModifiedDateTime: "2026-01-01T00:00:00Z" });
    const { next } = await round(null);
    put("a", 1, { lastModifiedDateTime: "2026-01-02T00:00:00Z" });
    expect((await round(next)).ids).toEqual([]);
  });

  it("tells deleted events from those moved out of the window", async () => {
    const { outlook, round, put } = setup();
    for (const id of names(5)) put(id, 1, { subject: "secret" });
    const { next } = await round(null);
    outlook.delete("e0");
    outlook.delete("e1", { trash: true });
    put("e2", 300);
    put("e3", 1, { isCancelled: true });
    outlook.refuse.set("e4", () => Response.json({ id: 5 }));
    outlook.delete("e4");
    const { items, ids, next: after } = await round(next);
    expect(ids).toEqual(["-e3", "-e0", "-e1", "e2", "-e4"]);
    expect(items[1]).toEqual({
      source_id: "event:e0",
      kind: "calendar.event",
      data: {
        id: "e0",
        status: "cancelled",
        calendar: { id: "c1", name: "Calendar", primary: true },
      },
    });
    expect((await round(after)).ids).toEqual([]);
  });

  it("moves its window along every week, and lets the past go quietly", async () => {
    const { round, put, clock, asked } = setup();
    put("past", -28);
    put("a", 1);
    put("later", 183);
    const first = await round(null);
    expect(first.ids).toEqual(["past", "a"]);
    clock.advance(7 * DAY - 1);
    const quiet = await round(first.next);
    expect(quiet.ids).toEqual([]);
    clock.advance(1);
    const before = asked().length;
    const moved = await round(quiet.next);
    expect(moved.ids).toEqual(["later"]);
    expect(asked().slice(before)).toEqual(["changes", "list"]);
  });

  it("goes on over many pages and calls, also after a restart, with a short cursor", async () => {
    const { outlook, connector, make, round, put } = setup();
    outlook.pageSize = 30;
    for (const id of names(200)) put(id);
    const one = await connector.fetchSince(null, signal());
    expect(one.more).toBe(true);
    expect(one.items).toHaveLength(120);
    expect(one.next?.length).toBeLessThan(100);
    put("new");
    const rest = await round(one.next, make());
    expect([...one.items.map(idOf), ...rest.ids]).toEqual([...names(200), "new"]);
    expect((await round(rest.next)).ids).toEqual([]);
  });

  it("gives the same again when the caller lost the last answer", async () => {
    const { connector, round, put } = setup();
    for (const id of names(150)) put(id);
    const one = await connector.fetchSince(null, signal());
    const two = await connector.fetchSince(one.next, signal());
    expect(two.items).toHaveLength(50);
    expect(await connector.fetchSince(one.next, signal())).toEqual(two);
    expect((await round(two.next)).ids).toEqual([]);
  });

  it("stops a slow call and goes on from there", async () => {
    const { outlook, connector, round, put, clock } = setup();
    put("a");
    outlook.refuse.set("changes", () => {
      clock.advance(15_000);
      return undefined;
    });
    const one = await connector.fetchSince(null, signal());
    expect(one).toMatchObject({ items: [], more: true });
    expect((await round(one.next)).ids).toEqual(["a"]);
  });

  it("finds what changed and what is gone after its link has ended", async () => {
    const { outlook, connector, round, put } = setup();
    for (const id of names(3)) put(id);
    const { next } = await round(null);
    outlook.delete("e1");
    put("e2", 2);
    outlook.refuse.set("changes", when("$deltatoken", ended));
    expect((await round(next)).ids).toEqual(["e2", "-e1"]);
    expect(await connector.health(signal())).toEqual({ status: "ok" });
  });

  it("lists the window without a list of changes when that keeps ending", async () => {
    const { outlook, round, put, asked } = setup();
    put("a");
    const more = "https://graph.microsoft.com/v1.0/me/calendarView/delta?$skiptoken=1";
    outlook.refuse.set("changes", (url) =>
      url.searchParams.has("$skiptoken")
        ? ended()
        : Response.json({ value: [], "@odata.nextLink": more }),
    );
    const { ids, next } = await round(null);
    expect(ids).toEqual(["a"]);
    expect(asked()).toEqual(["calendar", ...Array(4).fill("changes"), "list"]);
    outlook.refuse.clear();
    outlook.delete("a");
    expect((await round(next)).ids).toEqual(["-a"]);
  });

  it("starts a listing over once, then says so and tries again next time", async () => {
    const { outlook, connector, round, put } = setup();
    outlook.pageSize = 2;
    for (const id of names(3)) put(id);
    outlook.refuse.set(
      "list",
      when("$skip", () => new Response("", { status: 400 })),
    );
    const short = await round(null);
    // Nothing is reported as deleted on the strength of half a listing.
    expect(short.ids).toEqual(["e0", "e1"]);
    expect(await connector.health(signal())).toEqual({
      status: "degraded",
      message: "the calendar could not be listed to the end",
    });
    outlook.refuse.clear();
    expect((await round(short.next)).ids).toEqual(["e2"]);
    expect(await connector.health(signal())).toEqual({ status: "ok" });
  });

  it("skips an event it cannot read, says so, and does not call it deleted", async () => {
    const { outlook, connector, round, put } = setup();
    put("a");
    put("odd");
    const { next } = await round(null);
    put("odd", 1, { subject: 5 });
    const second = await round(next);
    expect(second.ids).toEqual([]);
    expect(await connector.health(signal())).toEqual({
      status: "degraded",
      message: "events DeskOS could not read: 1",
    });
    outlook.delete("odd");
    expect((await round(second.next)).ids).toEqual(["-odd"]);
    expect(await connector.health(signal())).toEqual({ status: "ok" });
  });

  it("hands over what it has before a failure, which the next call meets", async () => {
    const { outlook, connector, round, put, clock } = setup();
    outlook.pageSize = 2;
    for (const id of names(3)) put(id);
    outlook.refuse.set(
      "list",
      when("$skip", () => new Response("", { status: 429 })),
    );
    const one = await connector.fetchSince(null, signal());
    expect(one.items.map(idOf)).toEqual(["e0", "e1"]);
    await expect(connector.fetchSince(one.next, signal())).rejects.toMatchObject({
      status: "rate_limited",
    });
    outlook.refuse.clear();
    clock.advance(60_000);
    expect((await round(one.next)).ids).toEqual(["e2"]);
  });

  it("does not take an outage for a deletion", async () => {
    const { outlook, round, put } = setup();
    put("a");
    const { next } = await round(null);
    outlook.delete("a");
    outlook.refuse.set("a", () => new Response("", { status: 500 }));
    await expect(round(next)).rejects.toMatchObject({ httpStatus: 500 });
    outlook.refuse.clear();
    expect((await round(next)).ids).toEqual(["-a"]);
  });

  it("stops at once when the call is given up", async () => {
    const { outlook, connector } = setup();
    const controller = new AbortController();
    outlook.refuse.set("changes", () => {
      controller.abort(new Error("enough"));
      throw new Error("aborted");
    });
    await expect(connector.fetchSince(null, controller.signal)).rejects.toThrow("enough");
  });

  it("starts over from a cursor it cannot read or has no file for", async () => {
    const { round, put } = setup();
    put("a");
    const unknown = JSON.stringify({ v: 1, seen: "0".repeat(32) });
    for (const cursor of ["nonsense", '{"v":2}', unknown]) {
      expect((await round(cursor)).ids).toEqual(["a"]);
    }
  });
});
