import { describe, expect, it } from "vitest";
import {
  addPeople,
  foldWords,
  type MeetingPerson,
  markSelf,
  matchPerson,
  peopleListed,
  readTranscript,
  speakersIn,
} from "./people.ts";

const SAM: MeetingPerson = { name: "Sam Lee", email: "sam@pond.example" };
const JOSE: MeetingPerson = { name: "Jos\u00e9 \u00c1lvarez" };
const KIM: MeetingPerson = { name: "Kim van der Berg" };
const MAIL: MeetingPerson = { name: "ana.ruiz@pond.example", email: "ana.ruiz@pond.example" };
const ALL = [SAM, JOSE, KIM, MAIL];

describe("matching a name with who was there", () => {
  it.each([
    ["Sam Lee", SAM],
    ["sam", SAM],
    ["Lee, Sam", SAM],
    ["Sam L.", SAM],
    ["SAM@pond.example", SAM],
    ["Sam Lee <sam@pond.example>", SAM],
    ["Jose Alvarez", JOSE],
    ["Kim", KIM],
    ["van der Berg", KIM],
    ["Ana", MAIL],
    ["ana.ruiz@pond.example", MAIL],
  ])("takes %s", (said, person) => {
    expect(matchPerson(said, ALL)).toBe(person);
  });

  it.each([
    "Lee Roe",
    "Sam Roe",
    "Samuel",
    "Sa",
    "S.",
    "S. L.",
    "Sam Sam",
    "sam@evil.example",
    "Sam Lee <sam@evil.example>",
    "pond",
    "example",
    "everyone",
    "the team",
    "...",
    "",
  ])("finds nobody for %j", (said) => {
    expect(matchPerson(said, ALL)).toBe("nobody");
  });

  it("does not choose between two", () => {
    const roe = { name: "Sam Roe" };
    expect(matchPerson("Sam", [SAM, roe])).toBe("several");
    expect(matchPerson("Sam R.", [SAM, roe])).toBe(roe);
    const twin = { name: "Sam Lee", email: "sam2@pond.example" };
    expect(matchPerson("Sam Lee", [SAM, twin])).toBe("several");
    expect(matchPerson("sam2@pond.example", [SAM, twin])).toBe(twin);
    // The whole name of one is a part of another's.
    const sam = { name: "Sam" };
    expect(matchPerson("Sam", [SAM, sam])).toBe(sam);
  });

  it("does not take somebody for a person of whom less is known", () => {
    expect(matchPerson("Sam Lee", [{ name: "Sam" }])).toBe("nobody");
  });
});

describe("who speaks", () => {
  const names = (text: string) => speakersIn(text).map((p) => p.name);

  it("reads the usual labels", () => {
    expect(
      names(
        [
          "Sam Lee: hello",
          "[10:02] Kim van der Berg: hi",
          "00:01:12 Ana: yes",
          "Jos\u00e9 (10:04 AM): good",
          "O'Neil 0:12",
          "and what was said",
          "Sam Lee: again",
        ].join("\n"),
      ),
    ).toEqual(["Sam Lee", "Kim van der Berg", "Ana", "Jos\u00e9", "O'Neil"]);
  });

  it("takes no other line for a name", () => {
    expect(
      names(
        [
          "Action items: send it",
          "Note: it rains",
          "so the plan: we go",
          "So here is the plan: we go",
          "https://pond.example/a",
          "Speaker 1: hello",
          "10:30",
          "We meet at 10:30",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("goes through a huge text quickly", () => {
    const started = performance.now();
    speakersIn("Aa ".repeat(200_000));
    speakersIn(`${"Aa Bb Cc ".repeat(20)}\n`.repeat(5000));
    peopleListed(`Attendees:${" ".repeat(200_000)}x`);
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe("who the notes list", () => {
  it("reads one line, and a list below it", () => {
    expect(
      peopleListed("Attendees: Sam Lee, [[Kim]] and Ana (remote); jo@pond.example, and others"),
    ).toEqual([
      { name: "Sam Lee" },
      { name: "Kim" },
      { name: "Ana" },
      { name: "jo@pond.example", email: "jo@pond.example" },
    ]);
    expect(
      peopleListed("## Participants:\n\n- Sam Lee <sam@pond.example>\n- **Kim**\n\n- Later: no"),
    ).toEqual([SAM, { name: "Kim" }]);
    expect(peopleListed("**Present:** Sam")).toEqual([{ name: "Sam" }]);
  });

  it("reads nobody out of other lines", () => {
    expect(peopleListed("Sam: send the plans\nPeople like Kim\nPresent: 12, tbd")).toEqual([]);
  });
});

describe("putting people together", () => {
  it("adds only who is surely somebody else", () => {
    expect(addPeople([SAM], [{ name: "Sam" }, { name: "Kim" }, SAM])).toEqual([
      SAM,
      { name: "Kim" },
    ]);
    const two = [SAM, { name: "Sam Roe" }];
    expect(addPeople(two, [{ name: "Sam" }])).toEqual(two);
    expect(addPeople([{ name: "Kim" }], [{ name: "Kim", email: "kim@pond.example" }])).toEqual([
      { name: "Kim" },
    ]);
  });

  it("marks the owner, and nobody when it is not clear who that is", () => {
    expect(markSelf([SAM, KIM], ["sam@pond.example", "Sam Lee"])).toEqual([
      { ...SAM, self: true },
      KIM,
    ]);
    expect(markSelf([SAM, { name: "Sam Roe" }], ["Sam", "Ana"]).some((p) => p.self)).toBe(false);
  });
});

describe("reading a transcript", () => {
  it("keeps names and words of a subtitle file", () => {
    const vtt = [
      "WEBVTT",
      "",
      "1",
      "00:00:01.000 --> 00:00:03.000",
      "<v Sam Lee>I will send <i>12</i> plans</v>",
      "",
      "intro-2",
      "00:03.000 --> 00:05.000 align:start",
      "<v.loud Kim>Thanks",
      "12",
    ].join("\n");
    expect(readTranscript(vtt)).toBe("Sam Lee: I will send 12 plans\nKim: Thanks\n12");
    expect(readTranscript("1\n00:00:01,000 --> 00:00:03,000\nHello\n")).toBe("Hello");
  });

  it("leaves other text as it is", () => {
    expect(readTranscript("Sam: a <b> c\r\n12\n")).toBe("Sam: a <b> c\n12");
  });

  it("folds words of any script", () => {
    expect(foldWords("  I\u2019ll SEND \u00c9t\u00e9! ")).toBe("i ll send ete");
    expect(foldWords("\u6211\u4f1a\u53d1")).toBe("\u6211 \u4f1a \u53d1");
  });
});
