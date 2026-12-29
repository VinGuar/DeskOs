import path from "node:path";
import type { FetchPage, RawItem } from "@deskos/core";
import { AuditLog, ConnectorHost, ConnectorSync, SyncedItemStore } from "@deskos/core";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { GoogleCalendarConnector } from "./calendar.ts";
import { fingerprint, MAX_CALENDARS, MAX_PAGE_TOKEN, MAX_SYNC_TOKEN } from "./calendar-cursor.ts";
import { GoogleClient } from "./client.ts";
import { FakeCalendar } from "./fake-calendar.ts";

const ME = "me@example.com";
const TEAM = "team#x@group.example.com";
const DAY = 86_400_000;
const signal = () => new AbortController().signal;
const gone = () =>
  Response.json({ error: { errors: [{ reason: "fullSyncRequired" }] } }, { status: 410 });

function setup() {
  const clock = new FakeClock();
  const google = new FakeCalendar();
  const client = new GoogleClient({ token: async () => "t", fetch: google.fetch, clock });
  const make = () => new GoogleCalendarConnector({ id: "gcal", client, clock });
  const connector = make();
  /** Calls until the round ends. */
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
    return { items, ids: items.map((i) => (i.data as { id: string }).id), next, calls };
  }
  const addTeam = () =>
    google.calendars.push({ id: TEAM, summary: "Team", selected: true, accessRole: "reader" });
  const eventCalls = () => google.calls.filter((c) => c.calendar !== "list");
  return { clock, google, connector, make, round, addTeam, eventCalls };
}

describe("GoogleCalendarConnector", () => {
  it("lists a window first, then only what changed", async () => {
    const { google, round, clock, eventCalls } = setup();
    const now = clock.now();
    google.put(ME, { id: "a", summary: "Standup" });
    google.put(ME, { id: "b", summary: "Review" });
    const first = await round(null);
    expect(first.ids).toEqual(["a", "b"]);
    const same = { singleEvents: "true", showDeleted: "true", maxAttendees: "100" };
    expect(eventCalls()[0]?.query).toEqual({
      ...same,
      maxResults: "100",
      timeMin: new Date(Math.floor(now / 1000) * 1000 - 30 * DAY).toISOString(),
      timeMax: new Date(Math.floor(now / 1000) * 1000 + 180 * DAY).toISOString(),
    });

    expect((await round(first.next)).ids).toEqual([]);
    google.put(ME, { id: "b", summary: "Review, moved" });
    const second = await round(first.next);
    expect(second.items).toMatchObject([{ data: { id: "b", summary: "Review, moved" } }]);
    expect(eventCalls().at(-1)?.query).toEqual({ ...same, maxResults: "100", syncToken: "sync-2" });
  });

  it("hands over an event with its calendar and start, and only known fields", async () => {
    const { google, round } = setup();
    const start = "2026-01-05T10:00:00-05:00";
    google.put(ME, {
      id: "a",
      summary: "Standup",
      start: { dateTime: start, timeZone: "America/New_York" },
      attendees: [{ email: "sam@example.com", responseStatus: "accepted", comment: "late" }],
      attachments: [{ fileUrl: "x" }],
    });
    google.put(ME, { id: "day", start: { date: "2026-12-24" }, end: { date: "2026-12-25" } });
    google.put(ME, { id: "odd", start: { dateTime: "soon" } });
    const { items } = await round(null);
    const calendar = { id: ME, name: "Me", primary: true };
    expect(items[0]).toEqual({
      source_id: `event:${fingerprint(ME)}:a`,
      kind: "calendar.event",
      raw: ["description"],
      occurred_at: start,
      data: {
        id: "a",
        summary: "Standup",
        start: { dateTime: start, timeZone: "America/New_York" },
        attendees: [{ email: "sam@example.com", responseStatus: "accepted" }],
        calendar,
      },
    });
    expect(items[1]).not.toHaveProperty("occurred_at");
    expect(items[2]).not.toHaveProperty("occurred_at");
  });

  it("reports a deleted event without what it said", async () => {
    const { google, round } = setup();
    google.put(ME, { id: "a", summary: "Secret plan" });
    const { next, items: before } = await round(null);
    google.put(ME, { id: "a", summary: "Secret plan", status: "cancelled" });
    const { items } = await round(next);
    expect(items).toEqual([
      {
        source_id: before[0]?.source_id,
        kind: "calendar.event",
        data: { id: "a", status: "cancelled", calendar: { id: ME, name: "Me", primary: true } },
      },
    ]);
  });

  it("keeps ids apart by calendar and shortens very long ones", async () => {
    const { google, round, addTeam } = setup();
    addTeam();
    google.put(ME, { id: "a" });
    google.put(TEAM, { id: "a" });
    google.put(TEAM, { id: "v".repeat(1024) });
    google.put(TEAM, { id: `${"v".repeat(1023)}w` });
    const ids = (await round(null)).items.map((i) => i.source_id);
    expect(new Set(ids).size).toBe(4);
    expect(Math.max(...ids.map((id) => id.length))).toBeLessThanOrEqual(512);
  });

  it("reads the main calendar and the ticked ones it may see into", async () => {
    const { google, round, addTeam, eventCalls } = setup();
    addTeam();
    google.calendars.push(
      { id: "unticked", accessRole: "owner" },
      { id: "hidden", selected: true, hidden: true, accessRole: "owner" },
      { id: "gone", selected: true, deleted: true },
      { id: "busy", selected: true, accessRole: "freeBusyReader" },
      { id: "mine", summary: "Theirs", summaryOverride: "Mine", selected: true },
    );
    google.pageSize = 2;
    google.put("mine", { id: "a" });
    const { items } = await round(null);
    expect(eventCalls().map((c) => c.calendar)).toEqual([ME, "mine", TEAM]);
    expect(items).toMatchObject([{ data: { calendar: { name: "Mine", primary: false } } }]);
  });

  it("walks pages over several calls, for a full listing and for changes", async () => {
    const { google, round, clock, connector, eventCalls } = setup();
    google.pageSize = 2;
    for (const id of ["a", "b", "c", "d", "e"]) google.put(ME, { id });
    const one = await connector.fetchSince(null, signal());
    expect(one).toMatchObject({ more: true, items: [{}, {}] });
    clock.advance(5000);
    const rest = await round(one.next);
    expect(rest).toMatchObject({ ids: ["c", "d", "e"], calls: 2 });
    // The window must not move between pages.
    expect(new Set(eventCalls().map((c) => c.query.timeMin)).size).toBe(1);

    for (const id of ["f", "g", "h"]) google.put(ME, { id });
    expect((await round(rest.next)).ids).toEqual(["f", "g", "h"]);
    expect(eventCalls().at(-1)?.query).toMatchObject({ syncToken: "sync-5", pageToken: "page-2" });
  });

  it("ends a call after enough items and goes on with the next calendar", async () => {
    const { google, connector, addTeam } = setup();
    addTeam();
    for (let i = 0; i < 100; i++) google.put(ME, { id: `e${i}` });
    google.put(TEAM, { id: "t" });
    const one = await connector.fetchSince(null, signal());
    expect(one).toMatchObject({ more: true });
    expect(one.items).toHaveLength(100);
    const two = await connector.fetchSince(one.next, signal());
    expect(two).toMatchObject({ more: false, items: [{ data: { id: "t" } }] });
  });

  it("lists everything again after a week, so the window moves along", async () => {
    const { google, round, clock, eventCalls } = setup();
    google.put(ME, { id: "a" });
    const { next } = await round(null);
    clock.advance(7 * DAY - 1000);
    expect((await round(next)).ids).toEqual([]);
    clock.advance(1000);
    const again = await round(next);
    expect(again.ids).toEqual(["a"]);
    expect(eventCalls().at(-1)?.query.timeMax).toBe(
      new Date(Math.floor(clock.now() / 1000) * 1000 + 180 * DAY).toISOString(),
    );
    expect((await round(again.next)).ids).toEqual([]);
  });

  it("names its full listings and their window, a day short at either end", async () => {
    const { google, connector, clock } = setup();
    google.pageSize = 2;
    for (const id of ["a", "b", "c"]) google.put(ME, { id });
    const began = Math.floor(clock.now() / 1000);
    const one = await connector.fetchSince(null, signal());
    const listing = {
      prefix: `event:${fingerprint(ME)}:`,
      mark: String(began),
      from: new Date((began - 29 * 86_400) * 1000).toISOString(),
      to: new Date((began + 179 * 86_400) * 1000).toISOString(),
    };
    expect(one.listings).toEqual([{ ...listing, first: true, last: false }]);
    clock.advance(5000);
    const two = await connector.fetchSince(one.next, signal());
    expect(two.listings).toEqual([{ ...listing, first: false, last: true }]);
    google.put(ME, { id: "d" });
    const changes = await connector.fetchSince(two.next, signal());
    expect(changes.items).toHaveLength(1);
    expect(changes.listings).toBeUndefined();
  });

  it("an unticked calendar ends in an empty listing, once", async () => {
    const { google, round, connector, addTeam, clock } = setup();
    addTeam();
    google.put(TEAM, { id: "t" });
    const { next } = await round(null);
    (google.calendars[1] as { selected: boolean }).selected = false;
    const page = await connector.fetchSince(next, signal());
    expect(page.listings).toEqual([
      {
        prefix: `event:${fingerprint(TEAM)}:`,
        mark: `gone:${Math.floor(clock.now() / 1000)}`,
        first: true,
        last: true,
      },
    ]);
    expect((await connector.fetchSince(page.next, signal())).listings).toBeUndefined();
  });

  it("starts a calendar over when Google drops its sync token, and leaves the others", async () => {
    const { google, round, addTeam, eventCalls } = setup();
    addTeam();
    google.put(ME, { id: "a" });
    google.put(TEAM, { id: "t" });
    const { next } = await round(null);
    google.refuse.set(ME, (q) => (q.has("syncToken") ? gone() : undefined));
    const before = eventCalls().length;
    expect((await round(next)).ids).toEqual(["a"]);
    expect(eventCalls().slice(before)).toMatchObject([
      { calendar: ME, query: { syncToken: "sync-1" } },
      { calendar: ME, query: { timeMin: expect.any(String) } },
      { calendar: TEAM, query: { syncToken: "sync-1" } },
    ]);
  });

  it("passes over a calendar that keeps failing, after three tries", async () => {
    const { google, connector, addTeam } = setup();
    addTeam();
    google.put(TEAM, { id: "t" });
    google.refuse.set(ME, () => new Response("{}", { status: 500 }));
    const seen: string[] = [];
    let next: string | null = null;
    for (let i = 0; i < 4 && !seen.includes("t"); i++) {
      const page: FetchPage | null = await connector.fetchSince(next, signal()).catch(() => null);
      if (page === null) continue;
      seen.push(...page.items.map((item) => (item.data as { id: string }).id));
      next = page.next;
    }
    expect(seen).toEqual(["t"]);
    expect(await connector.health(signal())).toMatchObject({ status: "degraded" });
  });

  it("does not go round in circles when Google refuses every second page", async () => {
    const { google, round, connector } = setup();
    google.pageSize = 1;
    google.put(ME, { id: "a" });
    google.put(ME, { id: "b" });
    google.refuse.set(ME, (q) => (q.has("pageToken") ? gone() : undefined));
    expect(await round(null)).toMatchObject({ ids: ["a"], calls: 2 });
    expect(await connector.health(signal())).toMatchObject({ status: "error" });
  });

  it("skips a calendar it cannot read, says so, and catches up later", async () => {
    const { google, round, addTeam, connector } = setup();
    addTeam();
    google.put(ME, { id: "a" });
    google.put(TEAM, { id: "t" });
    const { next } = await round(null);
    google.put(TEAM, { id: "u" });
    google.refuse.set(TEAM, () => new Response("{}", { status: 404 }));
    const during = await round(next);
    expect(during.ids).toEqual([]);
    expect(await connector.health(signal())).toEqual({
      status: "degraded",
      message:
        "could not read 1 of 2 calendars: Google answered 404 for /calendar/v3/calendars/{calendar}/events",
    });
    google.refuse.clear();
    expect((await round(during.next)).ids).toEqual(["u"]);
    expect(await connector.health(signal())).toEqual({ status: "ok" });
    // Unticking a calendar that cannot be read settles it too.
    google.refuse.set(TEAM, () => new Response("{}", { status: 404 }));
    await round(during.next);
    google.calendars.pop();
    await round(during.next);
    expect(await connector.health(signal())).toEqual({ status: "ok" });
  });

  it("throws what concerns the whole sync, after handing over what it has", async () => {
    const { google, round, addTeam, connector } = setup();
    addTeam();
    google.put(ME, { id: "a" });
    google.put(TEAM, { id: "t" });
    google.refuse.set(TEAM, () => new Response("", { status: 503 }));
    const one = await connector.fetchSince(null, signal());
    expect(one).toMatchObject({ more: true, items: [{ data: { id: "a" } }] });
    await expect(connector.fetchSince(one.next, signal())).rejects.toMatchObject({
      status: "error",
      httpStatus: 503,
    });
    google.refuse.clear();
    expect((await round(one.next)).ids).toEqual(["t"]);
    google.refuse.set("list", () => new Response("{}", { status: 403 }));
    await expect(connector.fetchSince(null, signal())).rejects.toMatchObject({ httpStatus: 403 });
  });

  it("refuses tokens it could not keep", async () => {
    const { google, round, connector } = setup();
    google.put(ME, { id: "a" });
    google.tokenPrefix = "x".repeat(MAX_SYNC_TOKEN);
    await round(null);
    expect(await connector.health(signal())).toMatchObject({
      message: "could not read 1 of 1 calendars: Google sent no usable sync token",
    });
    google.refuse.set(ME, () => Response.json({ nextPageToken: "p".repeat(MAX_PAGE_TOKEN + 1) }));
    await round(null);
    expect(await connector.health(signal())).toMatchObject({
      message: "could not read 1 of 1 calendars: Google sent no usable page token",
    });
  });

  it("starts over from a cursor it cannot read", async () => {
    const { google, round } = setup();
    google.put(ME, { id: "a" });
    for (const cursor of ["nonsense", '{"v":2}', '{"v":1,"seen":{"x":1}}']) {
      expect((await round(cursor)).ids).toEqual(["a"]);
    }
  });

  it("keeps the longest cursor within what the host takes, and says what was left out", async () => {
    const { google, round, connector } = setup();
    for (let i = 0; i < MAX_CALENDARS + 1; i++) {
      google.calendars.push({ id: `c${i}`, selected: true });
    }
    google.tokenPrefix = "x".repeat(MAX_SYNC_TOKEN - 1);
    const { next } = await round(null);
    const long = "p".repeat(MAX_PAGE_TOKEN);
    google.refuse.set(ME, () => Response.json({ nextPageToken: long }));
    const page = await connector.fetchSince(next, signal());
    expect(page.next).toContain(long);
    expect(page.next?.length).toBeLessThanOrEqual(4096);
    expect(await connector.health(signal())).toEqual({
      status: "degraded",
      message: "reads at most 10 calendars, 2 left out: untick some in Google Calendar",
    });
  });
});

describe("Google Calendar through the sync engine", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const c of cleanups.splice(0)) c();
  });

  async function synced() {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const internalDir = path.join(t.dir, ".deskos");
    const { google, connector, clock, addTeam } = setup();
    const audit = new AuditLog({ internalDir, workspaceId: "ws", clock });
    const host = new ConnectorHost({ workspaceId: "ws", audit, clock });
    await host.add(connector);
    const items = new SyncedItemStore({ internalDir, workspaceId: "ws", clock });
    const sync = new ConnectorSync({ internalDir, host, items, clock });
    const ids = async () =>
      (await items.list("gcal")).map((i) => (i.data as { id: string }).id).sort();
    return { google, clock, addTeam, sync, ids };
  }
  const at = (ms: number) => ({ dateTime: new Date(ms).toISOString() });

  it("deletes an event that vanished while the sync token had lapsed, not older ones", async () => {
    const { google, clock, sync, ids } = await synced();
    const now = clock.now();
    google.put(ME, { id: "old", start: at(now - 20 * DAY) });
    google.put(ME, { id: "b", start: at(now + 10 * DAY) });
    google.put(ME, { id: "c", start: at(now + 20 * DAY) });
    google.put(ME, { id: "whole-day", start: { date: "2026-01-09" } });
    await sync.sync("gcal");
    expect(await ids()).toEqual(["b", "c", "old", "whole-day"]);
    clock.advance(15 * DAY);
    google.drop(ME, "b");
    google.drop(ME, "whole-day");
    google.refuse.set(ME, (q) => (q.has("syncToken") ? gone() : undefined));
    expect(await sync.sync("gcal")).toMatchObject({ outcome: "ok", removed: 1 });
    // "old" is before the window now, and a whole-day event has no moment to place it.
    expect(await ids()).toEqual(["c", "old", "whole-day"]);
  });

  it("deletes the events of a calendar that is no longer ticked", async () => {
    const { google, addTeam, sync, ids } = await synced();
    addTeam();
    google.put(ME, { id: "a" });
    google.put(TEAM, { id: "t" });
    await sync.sync("gcal");
    expect(await ids()).toEqual(["a", "t"]);
    (google.calendars[1] as { selected: boolean }).selected = false;
    expect(await sync.sync("gcal")).toMatchObject({ outcome: "ok", removed: 1 });
    expect(await ids()).toEqual(["a"]);
  });
});
