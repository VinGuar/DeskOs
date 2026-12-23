import { describe, expect, it } from "vitest";
import { type IcsEvent, type IcsWindow, readIcs } from "./calendar.ts";

const NEW_YORK = "America/New_York";
const window = (from: string, to: string, timeZone = NEW_YORK): IcsWindow => ({
  from: Date.parse(from),
  to: Date.parse(to),
  timeZone,
});
const YEAR = window("2026-01-01T00:00:00Z", "2027-01-01T00:00:00Z");

const file = (...lines: string[]): Uint8Array =>
  Buffer.from(["BEGIN:VCALENDAR", "VERSION:2.0", ...lines, "END:VCALENDAR", ""].join("\r\n"));
const event = (...lines: string[]): string[] => ["BEGIN:VEVENT", ...lines, "END:VEVENT"];
const read = (lines: string[], w = YEAR) => readIcs(file(...lines), w);
const starts = (events: IcsEvent[]) => events.map((e) => e.start.dateTime ?? e.start.date);

describe("readIcs", () => {
  it("reads an event with Google's field names", () => {
    const result = read([
      "X-WR-CALNAME:Work\\, mine",
      ...event(
        "UID:a@example.com",
        `DTSTART;TZID=${NEW_YORK}:20260305T090000`,
        `DTEND;TZID=${NEW_YORK}:20260305T100000`,
        "SUMMARY:Plan\\; then build",
        "DESCRIPTION:one\\ntwo \\\\ three",
        "LOCATION:Room 1",
        'ORGANIZER;CN="Lee: Ops":mailto:lee@example.com',
        "ATTENDEE;CN=Kim;PARTSTAT=ACCEPTED:mailto:kim@example.com",
        "ATTENDEE;CUTYPE=ROOM;CN=Room 1:MAILTO:room@example.com",
        "CLASS:PRIVATE",
        "TRANSP:TRANSPARENT",
        "STATUS:TENTATIVE",
        "URL:https://example.com/e",
        "X-GOOGLE-CONFERENCE:https://meet.example.com/abc",
        "LAST-MODIFIED:20260301T120000Z",
        "BEGIN:VALARM",
        "DESCRIPTION:not this one",
        "END:VALARM",
      ),
    ]);
    expect(result).toEqual({
      name: "Work, mine",
      unreadable: 0,
      unrepeated: 0,
      leftOut: 0,
      unknownZones: [],
      doubtful: new Set(),
      events: [
        {
          id: "a@example.com",
          iCalUID: "a@example.com",
          status: "tentative",
          summary: "Plan; then build",
          description: "one\ntwo \\ three",
          location: "Room 1",
          start: { dateTime: "2026-03-05T09:00:00-05:00", timeZone: NEW_YORK },
          end: { dateTime: "2026-03-05T10:00:00-05:00", timeZone: NEW_YORK },
          organizer: { email: "lee@example.com", displayName: "Lee: Ops" },
          attendees: [
            { email: "kim@example.com", displayName: "Kim", responseStatus: "accepted" },
            {
              email: "room@example.com",
              displayName: "Room 1",
              responseStatus: "needsAction",
              resource: true,
            },
          ],
          visibility: "private",
          transparency: "transparent",
          htmlLink: "https://example.com/e",
          hangoutLink: "https://meet.example.com/abc",
          updated: "2026-03-01T12:00:00.000Z",
        },
      ],
    });
  });

  it("reads whole days, durations, and events without an end", () => {
    const { events } = read([
      ...event("UID:day", "DTSTART;VALUE=DATE:20260305"),
      ...event("UID:days", "DTSTART;VALUE=DATE:20260306", "DTEND;VALUE=DATE:20260309"),
      ...event("UID:long", "DTSTART:20260310T100000Z", "DURATION:PT1H30M"),
      ...event("UID:none", "DTSTART:20260311T100000Z"),
    ]);
    expect(events.map((e) => [e.id, e.start, e.end])).toEqual([
      ["day", { date: "2026-03-05" }, { date: "2026-03-06" }],
      ["days", { date: "2026-03-06" }, { date: "2026-03-09" }],
      [
        "long",
        { dateTime: "2026-03-10T10:00:00Z", timeZone: "UTC" },
        { dateTime: "2026-03-10T11:30:00Z", timeZone: "UTC" },
      ],
      [
        "none",
        { dateTime: "2026-03-11T10:00:00Z", timeZone: "UTC" },
        { dateTime: "2026-03-11T10:00:00Z", timeZone: "UTC" },
      ],
    ]);
  });

  it("keeps what happens at least partly in the window", () => {
    const lines = [
      ...event("UID:before", "DTSTART:20260301T100000Z", "DTEND:20260302T000000Z"),
      ...event("UID:into", "DTSTART:20260301T230000Z", "DTEND:20260302T000001Z"),
      ...event("UID:at", "DTSTART:20260302T000000Z"),
      ...event("UID:last", "DTSTART:20260302T235959Z", "DTEND:20260303T100000Z"),
      ...event("UID:after", "DTSTART:20260303T000000Z"),
    ];
    const { events } = read(lines, window("2026-03-02T00:00:00Z", "2026-03-03T00:00:00Z"));
    expect(events.map((e) => e.id)).toEqual(["into", "at", "last"]);
  });

  it("counts a whole day as the owner's day", () => {
    const lines = event("UID:d", "DTSTART;VALUE=DATE:20260302");
    // 2 March in New York ends at 05:00 UTC on the 3rd.
    const late = ["2026-03-03T04:00:00Z", "2026-03-04T00:00:00Z"] as const;
    expect(read(lines, window(...late)).events).toHaveLength(1);
    expect(read(lines, window(...late, "UTC")).events).toHaveLength(0);
  });

  it("joins folded lines, also inside a character", () => {
    const [head, tail] = [Buffer.from("SUMMARY:caf"), Buffer.from("é \u{1F4C5}")];
    const bytes = Buffer.concat([
      Buffer.from("BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:x\nDTSTART:20260305T100000Z\n"),
      head,
      tail.subarray(0, 1),
      Buffer.from("\r\n "),
      tail.subarray(1, 5),
      Buffer.from("\n\t"),
      tail.subarray(5),
      Buffer.from("\nEND:VEVENT\nEND:VCALENDAR"),
    ]);
    expect(readIcs(bytes, YEAR).events[0]?.summary).toBe("café \u{1F4C5}");
  });

  it("leaves out bad and cancelled events and goes on", () => {
    const result = read([
      ...event("UID:bad", "DTSTART:20260230T100000Z"),
      ...event("UID:nothing", "SUMMARY:no start"),
      ...event("UID:off", "DTSTART:20260305T100000Z", "STATUS:CANCELLED"),
      "this line is broken",
      ...event("UID:good", "DTSTART:20260305T100000Z", 'X-NOTE;CN="open:quote'),
    ]);
    expect(result.events.map((e) => e.id)).toEqual(["good"]);
    expect(result.unreadable).toBe(2);
  });

  it("takes the newer of two versions of an event", () => {
    const { events } = read([
      ...event("UID:a", "SEQUENCE:2", "DTSTART:20260305T100000Z", "SUMMARY:new"),
      ...event("UID:a", "SEQUENCE:1", "DTSTART:20260304T100000Z", "SUMMARY:old"),
    ]);
    expect(events.map((e) => e.summary)).toEqual(["new"]);
  });

  it("makes up the same id every time when an event has none", () => {
    const lines = event("DTSTART:20260305T100000Z", "SUMMARY:No id");
    const [a, b] = [read(lines).events[0], read(lines).events[0]];
    expect(a?.id).toMatch(/^deskos-[0-9a-f]{32}$/);
    expect(b?.id).toBe(a?.id);
  });

  it("leaves out long guest lists and links that are not web pages", () => {
    const guests = Array.from({ length: 101 }, (_, i) => `ATTENDEE:mailto:g${i}@example.com`);
    const url = "URL:javascript:alert(1)";
    const [found] = read(event("UID:a", "DTSTART:20260305T100000Z", url, ...guests)).events;
    expect(found).toMatchObject({ attendeesOmitted: true });
    expect(found).not.toHaveProperty("attendees");
    expect(found).not.toHaveProperty("htmlLink");
  });

  it("keeps the first 5000 occurrences", () => {
    const daily = Array.from({ length: 20 }, (_, i) =>
      event(`UID:e${i}`, "DTSTART:20260101T100000Z", "RRULE:FREQ=DAILY"),
    ).flat();
    const { events, leftOut } = read(daily);
    expect(events).toHaveLength(5000);
    expect(leftOut).toBe(20 * 365 - 5000);
    expect(events.at(-1)?.start.dateTime).toBe("2026-09-07T10:00:00Z");
  });
});

describe("a file that cannot be used", () => {
  const readText = (text: string) => () => readIcs(Buffer.from(text), YEAR);

  it("is refused without quoting it", () => {
    expect(readText("<html>secret</html>")).toThrow(/^this is not a calendar file$/);
    expect(readText("")).toThrow("the calendar file is empty");
    expect(readText("BEGIN:VCALENDAR\nBEGIN:VEVENT\nEND:VCALENDAR")).toThrow("does not end");
    expect(readText("BEGIN:VCALENDAR\n".repeat(9))).toThrow("nested too deep");
  });

  it("is refused when it ends early, so no event looks deleted", () => {
    const whole = Buffer.from(file(...event("UID:a", "DTSTART:20260305T100000Z"))).toString();
    expect(readText(whole.replace("END:VCALENDAR", ""))).toThrow("ends too early");
  });

  it("stops repeating what asks for too much work, soon, and reads the rest", () => {
    const lines = Array.from({ length: 3000 }, (_, i) =>
      event(`UID:e${i}`, "DTSTART:10000101T100000Z", "RRULE:FREQ=DAILY;COUNT=1000000"),
    ).flat();
    const began = performance.now();
    const result = read([
      ...event("UID:good", "DTSTART:20260305T100000Z", "RRULE:FREQ=WEEKLY;COUNT=3"),
      ...lines,
    ]);
    expect(performance.now() - began).toBeLessThan(10_000);
    expect(result.unrepeated).toBe(3000);
    expect(result.doubtful.has("e1")).toBe(true);
    expect(result.events.filter((e) => e.iCalUID === "good")).toHaveLength(3);
  });

  it("one event that repeats from long ago does not cost the others theirs", () => {
    const old = (uid: string) =>
      event(`UID:${uid}`, "DTSTART:19700101T100000Z", "RRULE:FREQ=DAILY;COUNT=30000");
    const result = read([
      ...Array.from({ length: 10 }, (_, i) => old(`old${i}`)).flat(),
      ...event("UID:good", "DTSTART:20260305T100000Z", "RRULE:FREQ=WEEKLY;COUNT=3"),
    ]);
    expect(result.events.filter((e) => e.iCalUID === "good")).toHaveLength(3);
  });
});

describe("repeating events", () => {
  const weekly = [
    "UID:w",
    `DTSTART;TZID=${NEW_YORK}:20260302T090000`,
    `DTEND;TZID=${NEW_YORK}:20260302T093000`,
    "RRULE:FREQ=WEEKLY;COUNT=4",
  ];

  it("come as single occurrences that keep their local time", () => {
    const { events } = read(event(...weekly));
    expect(starts(events)).toEqual([
      "2026-03-02T09:00:00-05:00",
      "2026-03-09T09:00:00-04:00",
      "2026-03-16T09:00:00-04:00",
      "2026-03-23T09:00:00-04:00",
    ]);
    expect(events[1]).toMatchObject({
      id: "w_20260309T130000Z",
      recurringEventId: "w",
      iCalUID: "w",
      end: { dateTime: "2026-03-09T09:30:00-04:00" },
    });
  });

  it("follow EXDATE and RDATE", () => {
    const { events } = read(
      event(
        ...weekly,
        `EXDATE;TZID=${NEW_YORK}:20260309T090000`,
        "EXDATE;VALUE=DATE:20260316",
        "RDATE:20260401T130000Z,20260402T130000Z/PT1H",
      ),
    );
    expect(starts(events)).toEqual([
      "2026-03-02T09:00:00-05:00",
      "2026-03-23T09:00:00-04:00",
      "2026-04-01T09:00:00-04:00",
      "2026-04-02T09:00:00-04:00",
    ]);
  });

  it("keep the id of an occurrence that was moved, and drop a cancelled one", () => {
    const { events } = read([
      ...event(
        "UID:w",
        "RECURRENCE-ID:20260309T130000Z",
        "DTSTART:20260310T180000Z",
        "SUMMARY:moved",
      ),
      ...event(...weekly),
      ...event(
        "UID:w",
        `RECURRENCE-ID;TZID=${NEW_YORK}:20260316T090000`,
        `DTSTART;TZID=${NEW_YORK}:20260316T090000`,
        "STATUS:CANCELLED",
      ),
    ]);
    expect(events.map((e) => [e.id, e.start.dateTime, e.summary])).toEqual([
      ["w_20260302T140000Z", "2026-03-02T09:00:00-05:00", undefined],
      ["w_20260309T130000Z", "2026-03-10T18:00:00Z", "moved"],
      ["w_20260323T130000Z", "2026-03-23T09:00:00-04:00", undefined],
    ]);
  });

  it("end at UNTIL, which is in UTC", () => {
    const rule = (until: string) => [...weekly.slice(0, 3), `RRULE:FREQ=DAILY;UNTIL=${until}`];
    expect(read(event(...rule("20260304T140000Z"))).events).toHaveLength(3);
    expect(read(event(...rule("20260304T135959Z"))).events).toHaveLength(2);
    expect(read(event(...rule("20260304"))).events).toHaveLength(3);
  });

  it("show only the first occurrence when the rule is not one DeskOS follows", () => {
    for (const rule of ["FREQ=HOURLY", "FREQ=YEARLY;BYWEEKNO=20", "FREQ=DAILY;UNTIL=soon"]) {
      const result = read(event("UID:h", "DTSTART:20260305T100000Z", `RRULE:${rule}`));
      expect(result.events, rule).toHaveLength(1);
      expect(result.unrepeated, rule).toBe(1);
    }
  });

  it("take no long time when each lasts for thousands of years", () => {
    const began = performance.now();
    const lines = ["DTSTART:10000105T090000Z", "DTEND:99990105T090000Z", "RRULE:FREQ=DAILY"];
    expect(read(event("UID:l", ...lines)).leftOut).toBe(0);
    expect(performance.now() - began).toBeLessThan(5000);
  });

  it("whole days repeat by day", () => {
    const { events } = read(
      event("UID:b", "DTSTART;VALUE=DATE:19900229", "RRULE:FREQ=YEARLY") // Not a real day.
        .concat(event("UID:c", "DTSTART;VALUE=DATE:19900310", "RRULE:FREQ=YEARLY")),
    );
    expect(events.map((e) => [e.id, e.start.date, e.end.date])).toEqual([
      ["c_20260310", "2026-03-10", "2026-03-11"],
    ]);
  });
});

describe("time zones", () => {
  const eastern = [
    "BEGIN:VTIMEZONE",
    "TZID:Eastern Standard Time",
    "BEGIN:STANDARD",
    "DTSTART:16010101T020000",
    "TZOFFSETFROM:-0400",
    "TZOFFSETTO:-0500",
    "RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=1SU;BYMONTH=11",
    "END:STANDARD",
    "BEGIN:DAYLIGHT",
    "DTSTART:16010101T020000",
    "TZOFFSETFROM:-0500",
    "TZOFFSETTO:-0400",
    "RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=2SU;BYMONTH=3",
    "END:DAYLIGHT",
    "END:VTIMEZONE",
  ];
  const at = (tzid: string, ...times: string[]) =>
    times.flatMap((t) => event(`UID:${t}`, `DTSTART;TZID=${tzid}:${t}`));

  it("follow the file for a name only the file knows", () => {
    const times = ["20260115T090000", "20260308T013000", "20260308T033000", "20261101T030000"];
    const { events } = read([...eastern, ...at("Eastern Standard Time", ...times)]);
    expect(starts(events)).toEqual([
      "2026-01-15T09:00:00-05:00",
      "2026-03-08T01:30:00-05:00",
      "2026-03-08T03:30:00-04:00",
      "2026-11-01T03:00:00-05:00",
    ]);
    expect(events[0]?.start).not.toHaveProperty("timeZone");
  });

  it("agree with the real zone all year", () => {
    const daily = (uid: string, tzid: string) =>
      event(`UID:${uid}`, `DTSTART;TZID=${tzid}:20250101T013000`, "RRULE:FREQ=DAILY");
    const mine = read([...eastern, ...daily("a", "Eastern Standard Time")]).events;
    const real = read(daily("a", NEW_YORK)).events;
    expect(mine).toHaveLength(365);
    expect(starts(mine)).toEqual(starts(real));
  });

  it("keep the last offset of a zone whose rules have ended", () => {
    const ended = eastern.map((l) => (l.startsWith("RRULE") ? `${l};UNTIL=20101231T000000Z` : l));
    const { events } = read([...ended, ...at("Eastern Standard Time", "20260705T090000")]);
    expect(starts(events)).toEqual(["2026-07-05T09:00:00-05:00"]);
  });

  it("skip a gap forward and take the first of two", () => {
    const { events } = read(at(NEW_YORK, "20260308T023000", "20261101T013000"));
    expect(starts(events)).toEqual(["2026-03-08T03:30:00-04:00", "2026-11-01T01:30:00-04:00"]);
  });

  it("find the name inside a longer one", () => {
    const { events, unknownZones } = read(
      at("/example.org/20210210_1/Europe/Berlin", "20260705T090000"),
    );
    expect(events[0]?.start.timeZone).toBe("Europe/Berlin");
    expect(unknownZones).toEqual([]);
  });

  it("use the calendar's own zone, then the owner's, when there is none", () => {
    const lines = event("UID:f", "DTSTART:20260705T090000");
    expect(starts(read(lines).events)).toEqual(["2026-07-05T09:00:00-04:00"]);
    expect(starts(read(["X-WR-TIMEZONE:Asia/Kolkata", ...lines]).events)).toEqual([
      "2026-07-05T09:00:00+05:30",
    ]);
  });

  it("say which names mean nothing", () => {
    const result = read(at("Moon Time", "20260705T090000"));
    expect(starts(result.events)).toEqual(["2026-07-05T09:00:00-04:00"]);
    expect(result.unknownZones).toEqual(["Moon Time"]);
  });
});
