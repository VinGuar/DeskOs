import { rawItemSchema } from "@deskos/core";
import { describe, expect, it } from "vitest";
import { instantOf, toItem } from "./outlook-event.ts";
import { calendarSchema, eventSchema } from "./schemas.ts";

const calendar = calendarSchema.parse({
  id: "c1",
  name: "Calendar",
  owner: { address: "Me@example.com" },
});
const from = { id: "c1", name: "Calendar", primary: true };
const utc = (dateTime: string) => ({ dateTime, timeZone: "UTC" });
const read = (event: object) =>
  rawItemSchema.parse(toItem(eventSchema.parse({ id: "e1", ...event }), calendar));
const dataOf = (event: object) => read(event).data as Record<string, unknown>;

describe("an Outlook event", () => {
  it("comes in the shape the other calendars have", () => {
    const item = read({
      iCalUId: "uid-1",
      seriesMasterId: "series",
      subject: "Plan\r\nreview",
      body: { contentType: "text", content: "Bring notes.\r\n\r\n\r\n\r\nThanks" },
      location: { displayName: "Room 4" },
      start: utc("2026-12-23T15:00:00.0000000"),
      end: utc("2026-12-23T15:30:00.0000000"),
      organizer: { emailAddress: { name: "Sam", address: "sam@example.com" } },
      attendees: [
        {
          type: "required",
          status: { response: "none" },
          emailAddress: { name: "Me", address: "me@example.com" },
        },
        {
          type: "optional",
          status: { response: "declined" },
          emailAddress: { name: "Ana", address: "ana@example.com" },
        },
        { type: "resource", status: { response: "constructor" }, emailAddress: { name: "Room 4" } },
      ],
      responseStatus: { response: "tentativelyAccepted" },
      showAs: "tentative",
      sensitivity: "private",
      webLink: "https://outlook.office365.com/owa/?itemid=e1",
      onlineMeeting: { joinUrl: "https://teams.microsoft.com/l/x" },
      lastModifiedDateTime: "2026-12-20T10:00:00Z",
      categories: ["Red"],
    });
    expect(item).toEqual({
      source_id: "event:e1",
      kind: "calendar.event",
      raw: ["description"],
      occurred_at: "2026-12-23T15:00:00.000Z",
      data: {
        id: "e1",
        iCalUID: "uid-1",
        recurringEventId: "series",
        status: "tentative",
        summary: "Plan review",
        description: "Bring notes.\n\nThanks",
        location: "Room 4",
        start: { dateTime: "2026-12-23T15:00:00.000Z" },
        end: { dateTime: "2026-12-23T15:30:00.000Z" },
        organizer: { email: "sam@example.com", displayName: "Sam" },
        attendees: [
          { email: "me@example.com", displayName: "Me", self: true, responseStatus: "tentative" },
          { email: "ana@example.com", displayName: "Ana", responseStatus: "declined" },
          { displayName: "Room 4", resource: true },
        ],
        visibility: "private",
        htmlLink: "https://outlook.office365.com/owa/?itemid=e1",
        hangoutLink: "https://teams.microsoft.com/l/x",
        updated: "2026-12-20T10:00:00.000Z",
        calendar: from,
      },
    });
  });

  it("has dates and no moment when it takes whole days", () => {
    const item = read({
      isAllDay: true,
      start: utc("2026-12-24T00:00:00.0000000"),
      end: utc("2026-12-25T00:00:00.0000000"),
      showAs: "free",
    });
    expect(item.occurred_at).toBeUndefined();
    expect(item.data).toEqual({
      id: "e1",
      status: "confirmed",
      start: { date: "2026-12-24" },
      end: { date: "2026-12-25" },
      transparency: "transparent",
      calendar: from,
    });
  });

  it("says only that it was called off", () => {
    expect(read({ isCancelled: true, subject: "secret" })).toEqual({
      source_id: "event:e1",
      kind: "calendar.event",
      data: { id: "e1", status: "cancelled", calendar: from },
    });
  });

  it("manages with nothing but an id, and drops what makes no sense", () => {
    const nulls = { subject: null, body: null, start: null, attendees: null, organizer: null };
    const odd = {
      start: { dateTime: "soon", timeZone: "UTC" },
      webLink: "javascript:alert(1)",
      lastModifiedDateTime: "never",
      sensitivity: "constructor",
    };
    for (const event of [{}, nulls, odd]) {
      expect(dataOf(event)).toEqual({ id: "e1", status: "confirmed", calendar: from });
    }
  });

  it("turns HTML into text and cuts what is too long", () => {
    const html = "<style>x</style><p>Hello</p><p>you</p>";
    expect(dataOf({ body: { contentType: "html", content: html } }).description).toMatch(
      /^Hello\s+you$/,
    );
    const long = { body: { contentType: "text", content: "a".repeat(30_000) } };
    expect(dataOf(long).description).toHaveLength(20_000);
  });

  it("keeps only the owner of a long list of attendees", () => {
    const attendees = Array.from({ length: 101 }, (_, i) => ({
      emailAddress: { address: i === 50 ? "me@example.com" : `p${i}@example.com` },
    }));
    expect(dataOf({ attendees })).toMatchObject({
      attendees: [{ email: "me@example.com", self: true }],
      attendeesOmitted: true,
    });
  });

  it("reads times only in UTC, the zone Graph uses when none is asked for", () => {
    const at = Date.UTC(2026, 11, 23, 15);
    expect(instantOf(utc("2026-12-23T15:00:00.0000000"))).toBe(at);
    expect(instantOf(utc("2026-12-23T15:00:00"))).toBe(at);
    expect(instantOf({ dateTime: "2026-12-23T15:00:00", timeZone: "Etc/GMT+5" })).toBeNull();
    expect(instantOf(utc("2026-13-45T15:00:00"))).toBeNull();
    expect(instantOf(null)).toBeNull();
  });
});
