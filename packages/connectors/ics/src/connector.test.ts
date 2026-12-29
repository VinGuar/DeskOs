import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ConnectorFailure, type FetchPage, fetchPageSchema } from "@deskos/core";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { IcsConnector } from "./connector.ts";
import { CalendarFile } from "./file.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const DAY = 86_400_000;
/** The clock starts at 2026-01-01, so the window is 2025-12-02 to 2026-06-30. */
const file = (...lines: string[]) =>
  Buffer.from(["BEGIN:VCALENDAR", ...lines, "END:VCALENDAR", ""].join("\r\n"));
const event = (uid: string, start: string, ...more: string[]) =>
  [
    "BEGIN:VEVENT",
    ...(uid === "" ? [] : [`UID:${uid}`]),
    start.length === 8 ? `DTSTART;VALUE=DATE:${start}` : `DTSTART:${start}`,
    ...more,
    "END:VEVENT",
  ].join("\r\n");
const A = event("a", "20260110T090000Z", "SUMMARY:A");
const B = event("b", "20260111T090000Z", "SUMMARY:B");
const FAR = event("far", "20260601T090000Z");

function setup(first: Buffer) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const clock = new FakeClock();
  const stateDir = path.join(t.dir, "state");
  const state = { bytes: first, reads: 0 };
  const make = () =>
    new IcsConnector({
      id: "cal",
      source: {
        read: async () => {
          state.reads++;
          return state.bytes;
        },
      },
      stateDir,
      timeZone: "America/New_York",
      clock,
    });
  let connector = make();
  let cursor: string | null = null;
  const signal = new AbortController().signal;
  const fetchFrom = async (from: string | null): Promise<FetchPage> =>
    fetchPageSchema.parse(await connector.fetchSince(from, signal));
  return {
    clock,
    stateDir,
    state,
    fetchFrom,
    health: () => connector.health(signal),
    restart: () => {
      connector = make();
    },
    cursor: () => cursor,
    /** One call, going on from the last. */
    async next(bytes?: Buffer) {
      if (bytes) state.bytes = bytes;
      const page = await fetchFrom(cursor);
      cursor = page.next;
      return page;
    },
  };
}
type Data = { id: string; status: string; summary?: string };
const said = (page: FetchPage) =>
  page.items.map((i) => {
    const { id, status } = i.data as Data;
    return status === "cancelled" ? `-${id}` : id;
  });

describe("IcsConnector", () => {
  it("hands over everything once, then only what changed", async () => {
    const s = setup(file("X-WR-CALNAME:Work", A, B, event("day", "20260112")));
    const first = await s.next();
    expect(said(first)).toEqual(["a", "b", "day"]);
    expect(first.more).toBe(false);
    expect(first.items[0]).toEqual({
      source_id: expect.stringMatching(/^event:[\w-]{43}$/),
      kind: "calendar.event",
      raw: ["description"],
      occurred_at: "2026-01-10T09:00:00Z",
      data: expect.objectContaining({
        summary: "A",
        calendar: { id: "cal", name: "Work", primary: false },
      }),
    });
    expect(first.items[2]).not.toHaveProperty("occurred_at");

    s.restart();
    expect(said(await s.next())).toEqual([]);

    const changed = event("a", "20260110T100000Z", "SUMMARY:A");
    const second = await s.next(file("X-WR-CALNAME:Work", changed, event("day", "20260112")));
    expect(said(second)).toEqual(["a", "-b"]);
    expect(second.items.map((i) => i.source_id)).toEqual([
      first.items[0]?.source_id,
      first.items[1]?.source_id,
    ]);
    expect(second.items[1]?.data).toEqual({
      id: "b",
      status: "cancelled",
      calendar: { id: "cal", name: "Work", primary: false },
    });
    expect(said(await s.next())).toEqual([]);
  });

  it("does not take a new time of change for a change", async () => {
    const at = (time: string) => file(event("a", "20260110T090000Z", `LAST-MODIFIED:${time}`));
    const s = setup(at("20260101T000000Z"));
    await s.next();
    expect(said(await s.next(at("20260102T000000Z")))).toEqual([]);
  });

  it("gives the same answer again to a caller that lost it", async () => {
    const s = setup(file(A, B));
    await s.next();
    const saved = s.cursor();
    s.state.bytes = file(A);
    for (let i = 0; i < 3; i++) expect(said(await s.fetchFrom(saved))).toEqual(["-b"]);
    expect(readdirSync(s.stateDir)).toHaveLength(2);
  });

  it("starts over when its memory or the cursor is unusable", async () => {
    const s = setup(file(A));
    await s.next();
    const good = s.cursor();
    for (const bad of [null, "nonsense", "{}", '{"v":1,"seen":"../../x"}']) {
      expect(said(await s.fetchFrom(bad))).toEqual(["a"]);
    }
    const [name = ""] = readdirSync(s.stateDir);
    writeFileSync(path.join(s.stateDir, name), "{");
    expect(said(await s.fetchFrom(good))).toEqual(["a"]);
    expect(said(await s.fetchFrom(good))).toEqual([]);
  });

  it("keeps no contents of events in its memory", async () => {
    const s = setup(file(event("a", "20260110T090000Z", "SUMMARY:Very private")));
    await s.next();
    const [name = ""] = readdirSync(s.stateDir);
    expect(readFileSync(path.join(s.stateDir, name), "utf8")).not.toContain("private");
  });

  it("splits many events over calls, reading the calendar once", async () => {
    const many = Array.from({ length: 1100 }, (_, i) => event(`e${i}`, "20260110T090000Z"));
    const s = setup(file(...many));
    const pages = [await s.next(), await s.next(), await s.next()];
    expect(pages.map((p) => [p.items.length, p.more])).toEqual([
      [500, true],
      [500, true],
      [100, false],
    ]);
    expect(new Set(pages.flatMap(said)).size).toBe(1100);
    expect(s.state.reads).toBe(1);
    // A restart or a long wait in the middle costs another read and no events.
    const gone = await s.next(file());
    s.restart();
    const rest = [await s.next(), await s.next()];
    expect(new Set([gone, ...rest].flatMap(said)).size).toBe(1100);
    expect(s.state.reads).toBe(3);
  });

  it("reads again when a round was left lying", async () => {
    const many = Array.from({ length: 600 }, (_, i) => event(`e${i}`, "20260110T090000Z"));
    const s = setup(file(...many));
    await s.next();
    await s.clock.tick(5 * 60_000);
    expect((await s.next()).items).toHaveLength(100);
    expect(s.state.reads).toBe(2);
  });

  describe("does not report as deleted", () => {
    it("what left the window, and brings in what enters it", async () => {
      const s = setup(file(event("old", "20251210"), A, event("later", "20260705T090000Z")));
      expect(said(await s.next())).toEqual(["old", "a"]);
      const seen: string[] = [];
      for (let day = 0; day < 20; day++) {
        await s.clock.tick(DAY);
        seen.push(...said(await s.next()));
      }
      expect(seen).toEqual(["later"]);
    });

    it("an event that could not be read", async () => {
      const s = setup(file(A, B));
      await s.next();
      expect(said(await s.next(file(event("a", "soon"))))).toEqual(["-b"]);
      expect(await s.health()).toEqual({
        status: "degraded",
        message: "events that could not be read: 1",
      });
      // Once it can be read again, its absence counts.
      expect(said(await s.next(file()))).toEqual(["-a"]);
    });

    it("events without a UID while one of those could not be read", async () => {
      const s = setup(file(event("", "20260110T090000Z"), A));
      const [made] = said(await s.next());
      expect(said(await s.next(file(event("", "soon"))))).toEqual(["-a"]);
      expect(said(await s.next(file()))).toEqual([`-${made}`]);
    });

    it("occurrences of a rule that can no longer be followed", async () => {
      const s = setup(file(event("a", "20260110T090000Z", "RRULE:FREQ=DAILY;COUNT=3")));
      expect(await s.next()).toMatchObject({ items: { length: 3 } });
      const odd = file(event("a", "20260110T090000Z", "RRULE:FREQ=HOURLY;COUNT=3"));
      expect(said(await s.next(odd))).toEqual([]);
      expect((await s.health()).message).toMatch(/cannot follow/);
    });

    it("what was cut off because there are too many", async () => {
      const s = setup(file(A, FAR));
      await s.next();
      const daily = Array.from({ length: 5001 }, (_, i) => event(`e${i}`, "20260201T090000Z"));
      s.state.bytes = file(...daily);
      const seen: string[] = [];
      for (let more = true; more; ) {
        const page = await s.next();
        seen.push(...said(page));
        more = page.more;
      }
      expect(seen).toHaveLength(5001);
      expect(seen).toContain("-a");
      expect(seen).not.toContain("-far");
      expect((await s.health()).message).toMatch(/too many: 1$/);
      expect(said(await s.next(file(...daily.slice(0, 5000))))).toEqual(
        expect.arrayContaining(["-far"]),
      );
    });

    it("anything, when the calendar as a whole is unusable", async () => {
      const s = setup(file(A, B));
      await s.next();
      const saved = s.cursor();
      s.state.bytes = Buffer.from(file(A).toString().slice(0, -15));
      const err = await s.fetchFrom(saved).catch((e: unknown) => e);
      expect(ConnectorFailure.is(err)).toBe(true);
      expect(err).toMatchObject({ status: "error", message: "the calendar file ends too early" });
      s.state.bytes = file(A, B);
      expect(said(await s.next())).toEqual([]);
    });
  });

  it("reports a deletion at the far end of the window once it has moved on", async () => {
    const s = setup(file(event("edge", "20260629T200000Z")));
    expect(said(await s.next())).toEqual(["edge"]);
    expect(said(await s.next(file()))).toEqual([]);
    await s.clock.tick(DAY);
    expect(said(await s.next())).toEqual(["-edge"]);
  });

  it("copes with ids and texts of any size", async () => {
    const long = "x".repeat(100_000);
    const s = setup(
      file(
        event(long, "20260110T090000Z", `DESCRIPTION:${long}`, `SUMMARY:${long}`),
        event("__proto__", "20260111T090000Z"),
      ),
    );
    const page = await s.next();
    expect(JSON.stringify(page).length).toBeLessThan(25_000);
    expect(page.items).toHaveLength(2);
    expect(said(await s.next())).toEqual([]);
    expect(said(await s.next(file()))).toHaveLength(2);
  });

  it("is healthy when everything could be read", async () => {
    expect(await setup(file(A)).health()).toEqual({ status: "ok" });
    const zone = event("z", "20260110T090000Z").replace("DTSTART:", "DTSTART;TZID=Nowhere:");
    const odd = await setup(file(zone.replace("0000Z", "0000"))).health();
    expect(odd.message).toMatch(/unknown time zones .*: 1$/);
    expect(odd.message).not.toContain("Nowhere");
  });
});

describe("CalendarFile", () => {
  it("reads a file, and says what is wrong with others", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const signal = new AbortController().signal;
    const read = (name: string, s = signal) => new CalendarFile(path.join(t.dir, name)).read(s);
    writeFileSync(path.join(t.dir, "a.ics"), "hello");
    writeFileSync(path.join(t.dir, "big.ics"), Buffer.alloc(20 * 1024 * 1024 + 1));
    mkdirSync(path.join(t.dir, "folder"));
    expect(Buffer.from(await read("a.ics")).toString()).toBe("hello");
    await expect(read("none.ics")).rejects.toThrow("the calendar file is not there");
    await expect(read("folder")).rejects.toThrow("not a file");
    await expect(read("big.ics")).rejects.toThrow("20 MB");
    await expect(read("a.ics", AbortSignal.abort(new Error("stopped")))).rejects.toThrow("stopped");
  });
});
