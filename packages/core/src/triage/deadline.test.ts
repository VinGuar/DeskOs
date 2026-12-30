import { describe, expect, it } from "vitest";
import { triageNoteSchema } from "../connectors/connector.ts";
import { dueDate, findDue } from "./deadline.ts";
import { findQuestion } from "./question.ts";

const NEW_YORK = "America/New_York";
/** Wednesday 30 December 2026, ten in the morning in New York. */
const SENT = "2026-12-30T15:00:00Z";

const due = (text: string) => findDue(text, findQuestion(text));
const read = (text: string, at = SENT, zone = NEW_YORK) => {
  const words = due(text);
  return words === undefined ? undefined : dueDate(words, at, zone);
};

describe("deadlines in a text", () => {
  it.each([
    ["Please send it by Friday.", "by Friday", "2027-01-01"],
    ["Hi! We need this by tomorrow, thanks", "by tomorrow", "2026-12-31"],
    ["Can you send it tomorrow?", "tomorrow", "2026-12-31"],
    ["Can you look at it today?", "today", "2026-12-30"],
    ["Could I get it by Wednesday?", "by Wednesday", "2026-12-30"],
    ["Needed by next Friday", "by next Friday", "2027-01-08"],
    ["Before Friday please", "Before Friday", "2026-12-31"],
    ["On or before Friday please", "On or before Friday", "2027-01-01"],
    ["Due: Mon", "Due: Mon", "2027-01-04"],
    ["The deadline is January 8th", "deadline is January 8th", "2027-01-08"],
    ["Invoice 7, due 8 January 2028", "due 8 January 2028", "2028-01-08"],
    ["Invoice 7, due December 1", "due December 1", "2026-12-01"],
    ["RSVP by Friday, January 8.", "by Friday, January 8", "2027-01-08"],
    ["Reply by the 15th.", "by the 15th", "2027-01-15"],
    ["Reply by Friday the 15th.", "by Friday the 15th", "2027-01-15"],
    ["Due date: 2027-02-03", "Due date: 2027-02-03", "2027-02-03"],
    ["You have until Monday", "have until Monday", "2027-01-04"],
    ["Get it in by EOD", "by EOD", "2026-12-30"],
    ["Get it in before end of day Friday", "before end of day Friday", "2027-01-01"],
    ["by the end of the week, please", "by the end of the week", "2027-01-01"],
    ["no later than the end of the month", "no later than the end of the month", "2026-12-31"],
    ["I was wondering if you could do it by Friday", "by Friday", "2027-01-01"],
    ["We will need it by Friday", "by Friday", "2027-01-01"],
  ])("a day: %s", (text, words, day) => {
    expect(due(text)).toBe(words);
    expect(read(text)).toBe(day);
  });

  it.each([
    ["by 5pm", "2026-12-30T22:00:00.000Z"],
    ["by 9 a.m.", "2026-12-31T14:00:00.000Z"],
    ["by 17:00 on Friday", "2027-01-01T22:00:00.000Z"],
    ["by noon tomorrow", "2026-12-31T17:00:00.000Z"],
    ["by Friday 5:30pm", "2027-01-01T22:30:00.000Z"],
    ["by January 8 at 12am", "2027-01-08T05:00:00.000Z"],
    ["tomorrow before 5 PM", "2026-12-31T22:00:00.000Z"],
    ["before 5pm Friday", "2027-01-01T22:00:00.000Z"],
  ])("a moment on the owner's clock: %s", (text, moment) => {
    expect(read(text)).toBe(moment);
  });

  it("a time on a named clock keeps its day only", () => {
    expect(read("Send it by 5pm PT")).toBe("2026-12-30");
    expect(read("Send it by Friday 5pm CET, please")).toBe("2027-01-01");
    expect(read("Send it by 17:00 UTC on it")).toBe("2026-12-30");
    expect(read("Send it tomorrow by 5pm EST")).toBe("2026-12-31");
  });

  it.each([
    "I'll send it by Friday.",
    "We will have it ready by Friday",
    "The invoice was due Friday",
    "It is not due Friday",
    "See you on Friday",
    "Lunch on Friday?",
    "Reviewed by the 3rd party",
    "Sent by monday.com",
    "Made by Sunny",
    "Done by 5 people",
    "by 5:30",
    "by 1/5",
    "by May",
    "> by Friday",
    "ok\n-- \nby Friday",
    "stand-by Friday",
    "",
  ])("none in %j", (text) => {
    expect(due(text)).toBeUndefined();
  });

  it("the question's own deadline comes first", () => {
    expect(due("The other one is due Monday. Can you send this by Friday?")).toBe("by Friday");
    expect(due("Can you send it tomorrow? It is due Monday.")).toBe("due Monday");
  });

  it("counts from the message's day where the owner is", () => {
    // Still Wednesday in New York, already Thursday in Tokyo.
    const at = "2026-12-31T02:00:00Z";
    expect(read("by tomorrow", at)).toBe("2026-12-31");
    expect(read("by tomorrow", at, "Asia/Tokyo")).toBe("2027-01-01");
    // An hour that is skipped when summer time begins.
    expect(read("by March 14 at 2:30am")).toBe("2027-03-14T07:30:00.000Z");
  });

  it("weeks and months that turn over", () => {
    const sunday = "2027-01-03T15:00:00Z";
    expect(read("by next Monday", sunday)).toBe("2027-01-04");
    expect(read("by next Sunday", sunday)).toBe("2027-01-10");
    expect(read("by end of week", sunday)).toBe("2027-01-08");
    expect(read("by the 31st", "2027-02-10T15:00:00Z")).toBe("2027-03-31");
    expect(read("due December 20", "2027-01-05T15:00:00Z")).toBe("2026-12-20");
    expect(read("by the end of the month", "2028-02-10T15:00:00Z")).toBe("2028-02-29");
  });

  it("no day that does not exist, and none without a date to count from", () => {
    expect(read("by February 30")).toBeUndefined();
    expect(read("by 2027-13-01")).toBeUndefined();
    expect(read("by Friday", "no date")).toBeUndefined();
  });

  it("always fits a note", () => {
    const longest = "no later than 11.30 p.m., on Wednesday, September 30th, 2026";
    const words = due(longest);
    expect(words).toBe(longest);
    expect(triageNoteSchema.safeParse({ thread: "t", signals: [], due: words }).success).toBe(true);
  });

  it("takes time in proportion to the text", () => {
    const started = performance.now();
    for (const piece of [
      "by ",
      "due ",
      "i will ",
      "by the ",
      "friday, ",
      "5pm ",
      "by 5pm PT ",
      "1",
    ]) {
      due(`${piece.repeat(20_000)}x`);
    }
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
