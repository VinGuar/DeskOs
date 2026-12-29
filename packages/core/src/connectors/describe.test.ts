import { describe, expect, it } from "vitest";
import { describeCalendarEvent, describeChatMessage, describeDocument } from "./describe.ts";

describe("describing shared item shapes", () => {
  it("a calendar event: when, where, who, my answer, then the description", () => {
    const got = describeCalendarEvent(
      {
        source_id: "event:primary:e1",
        kind: "calendar.event",
        occurred_at: "2026-12-30T15:00:00Z",
        data: {
          id: "e1",
          status: "tentative",
          summary: "Budget review",
          description: "Bring the Q1 numbers.",
          location: "Room 4",
          start: { dateTime: "2026-12-30T10:00:00-05:00", timeZone: "America/New_York" },
          end: { dateTime: "2026-12-30T11:00:00-05:00" },
          organizer: { email: "sam@example.com", displayName: "Sam" },
          attendees: [
            { email: "me@example.com", self: true, responseStatus: "accepted" },
            { email: "ana@example.com" },
          ],
          attendeesOmitted: true,
          htmlLink: "https://calendar.example.com/e1",
          hangoutLink: "http://not-https.example.com",
          calendar: { id: "primary", name: "Work" },
        },
      },
      { provider: "Google Calendar" },
    );
    expect(got).toEqual({
      kind: "event",
      title: "Budget review",
      text: [
        "When: 2026-12-30T10:00:00-05:00 (America/New_York) to 2026-12-30T11:00:00-05:00",
        "Where: Room 4",
        "Calendar: Work (Google Calendar)",
        "Organizer: Sam <sam@example.com>",
        "People: me@example.com, ana@example.com, and others",
        "My answer: accepted",
        "Status: tentative",
        "",
        "Bring the Q1 numbers.",
      ].join("\n"),
      link: "https://calendar.example.com/e1",
    });
  });

  it("a whole-day event, purged", () => {
    const got = describeCalendarEvent(
      {
        source_id: "e",
        kind: "calendar.event",
        data: { id: "e", start: { date: "2026-12-25" }, end: { date: "2026-12-26" } },
        purged_at: "2027-04-01T00:00:00Z",
      },
      { provider: "Calendar feed" },
    );
    expect(got?.title).toBe("(no title)");
    expect(got?.text).toContain("When: 2026-12-25 (all day) to 2026-12-26 (all day)");
    expect(got?.text).toContain("deleted after the retention period");
  });

  it("a chat message: who, where, and where a reply goes", () => {
    const got = describeChatMessage(
      {
        source_id: "message:C1:1",
        kind: "chat.message",
        occurred_at: "2026-12-29T09:00:00Z",
        data: {
          id: "C1:1",
          from: { name: "Sam" },
          channel: "#launch",
          text: "Numbers by Friday?\nThanks",
          text_cut: true,
          files: ["plan.pdf"],
          mentions_me: true,
          link: "https://chat.example.com/C1/1",
        },
      },
      { provider: "Slack", reply: { type: "message", target: "C1:1" } },
    );
    expect(got).toEqual({
      kind: "message",
      title: "Sam in #launch: Numbers by Friday?",
      text: [
        "From: Sam",
        "Where: #launch (Slack)",
        "When: 2026-12-29T09:00:00Z",
        "Names me: yes",
        "Files: plan.pdf",
        "",
        "Numbers by Friday?\nThanks\n[only the beginning was kept]",
      ].join("\n"),
      link: "https://chat.example.com/C1/1",
      reply: { type: "message", target: "C1:1" },
    });
  });

  it("a document, also one that could not be read", () => {
    const got = describeDocument(
      {
        source_id: "doc:1",
        kind: "docs.document",
        data: {
          id: "1",
          type: "document",
          title: "Plan",
          path: "a/Plan.md",
          text: "",
          unread: "too_large",
        },
      },
      { provider: "Folder" },
    );
    expect(got).toEqual({
      kind: "document",
      title: "Plan",
      text: "Source: Folder\nPath: a/Plan.md\nCould not be read: too large",
    });
  });

  it("nothing for data that is not an object", () => {
    const item = { source_id: "x", kind: "chat.message", data: "text" };
    expect(describeChatMessage(item, { provider: "p" })).toBeNull();
    expect(describeCalendarEvent(item, { provider: "p" })).toBeNull();
    expect(describeDocument(item, { provider: "p" })).toBeNull();
  });
});
