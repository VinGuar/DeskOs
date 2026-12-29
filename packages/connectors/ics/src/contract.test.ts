import { writeFileSync } from "node:fs";
import path from "node:path";
import { connectorContract, FaultyFetch } from "@deskos/connector-contract";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { IcsConnector } from "./connector.ts";
import { CalendarFeed } from "./feed.ts";
import { CalendarFile } from "./file.ts";

/** The address of a private feed is what signs in: whoever has it can read the calendar. */
const ADDRESS = `https://cal.example.com/${["contract", "feed", "secret"].join("-")}/basic.ics`;

/** A calendar that grows by an event a day from the clock's start, 2026-01-01. */
function calendar(events: number): string {
  const lines = ["BEGIN:VCALENDAR"];
  for (let i = 0; i < events; i++) {
    const day = String(i + 2).padStart(2, "0");
    lines.push("BEGIN:VEVENT", `UID:e${i}`, `DTSTART:202601${day}T090000Z`, "END:VEVENT");
  }
  return [...lines, "END:VCALENDAR", ""].join("\r\n");
}

connectorContract("calendar feed", async () => {
  const t = makeTempDir();
  const clock = new FakeClock();
  let events = 0;
  const faulty = new FaultyFetch(async () => new Response(calendar(events), { status: 200 }));
  const source = new CalendarFeed({
    address: async () => ADDRESS,
    fetch: faulty.fetch,
    resolve: async () => ["93.184.216.34"],
    clock,
  });
  return {
    connector: new IcsConnector({
      id: "feed",
      source,
      stateDir: path.join(t.dir, "state"),
      timeZone: "UTC",
      clock,
    }),
    internalDir: path.join(t.dir, ".deskos"),
    add: () => {
      events++;
    },
    fail: (fault) => faulty.fail(fault),
    advance: (ms) => clock.advance(ms),
    secret: ADDRESS,
    cleanup: t.cleanup,
  };
});

connectorContract("calendar file", async () => {
  const t = makeTempDir();
  const clock = new FakeClock();
  const file = path.join(t.dir, "calendar.ics");
  let events = 0;
  writeFileSync(file, calendar(0));
  return {
    connector: new IcsConnector({
      id: "file",
      source: new CalendarFile(file),
      stateDir: path.join(t.dir, "state"),
      timeZone: "UTC",
      clock,
    }),
    internalDir: path.join(t.dir, ".deskos"),
    add: () => writeFileSync(file, calendar(++events)),
    cleanup: t.cleanup,
  };
});
