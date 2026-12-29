import { readFileSync } from "node:fs";
import path from "node:path";
import { AuditLog, ConnectorHost, type RawItem } from "@deskos/core";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { IcsConnector } from "./connector.ts";
import { CalendarFeed } from "./feed.ts";

const FIXTURES = path.join(import.meta.dirname, "..", "fixtures");
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

/** A recorded feed, read through the real feed client on the day it was recorded. */
async function replay(file: string, recordedAt: string) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const clock = new FakeClock(Date.parse(recordedAt));
  const bytes = readFileSync(path.join(FIXTURES, file));
  const source = new CalendarFeed({
    address: async () => "https://calendar.example.com/feed.ics",
    fetch: async () =>
      new Response(bytes, { status: 200, headers: { "content-type": "text/calendar" } }),
    resolve: async () => ["93.184.216.34"],
    clock,
  });
  const connector = new IcsConnector({
    id: "holidays",
    source,
    stateDir: path.join(t.dir, "state"),
    timeZone: "UTC",
    clock,
  });
  const host = new ConnectorHost({
    workspaceId: "ws",
    audit: new AuditLog({ internalDir: path.join(t.dir, ".deskos"), workspaceId: "ws" }),
    clock,
  });
  await host.add(connector);
  const items: RawItem[] = [];
  let cursor: string | null = null;
  for (let more = true, calls = 0; more && calls < 20; calls++) {
    const page = await host.read("holidays", cursor);
    items.push(...page.items);
    cursor = page.next;
    more = page.more;
  }
  return { items, health: await host.checkHealth("holidays") };
}

describe("recorded calendars", () => {
  it("Google's public holiday feed: whole days in the window, nothing doubtful", async () => {
    const { items, health } = await replay("google-holidays-us.ics", "2026-12-29T22:45:29Z");
    const days = items.map((i) => {
      const data = i.data as { summary?: string; start?: { date?: string } };
      return `${data.start?.date} ${data.summary}`;
    });
    expect(days).toContain("2026-12-25 Christmas Day");
    expect(days).toContain("2027-01-01 New Year's Day");
    // 30 days back, 180 ahead: nothing from earlier years, nothing past June.
    for (const day of days) expect(day >= "2026-11-29" && day < "2027-06-28").toBe(true);
    // Whole days have no moment, and the description is what somebody wrote.
    expect(items.every((i) => i.occurred_at === undefined)).toBe(true);
    expect(items.every((i) => i.raw?.includes("description"))).toBe(true);
    expect(health).toMatchObject({ status: "ok" });
  });
});
