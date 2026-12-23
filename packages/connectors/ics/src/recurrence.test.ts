import { describe, expect, it } from "vitest";
import { Budget, DAY, expand, parseRule } from "./recurrence.ts";

const wall = (text: string) => Date.parse(`${text}Z`);

/** The first occurrences, as days (and times when they are not at 09:00). */
function list(text: string, start: string, count = 6, from = start, years = 30): string[] {
  const rule = parseRule(text);
  if (!rule) throw new Error(`not a rule: ${text}`);
  const at = wall(from);
  return expand(
    rule,
    wall(start),
    undefined,
    { from: at, to: at + years * 366 * DAY },
    new Budget(1e6),
  )
    .slice(0, count)
    .map((w) => new Date(w).toISOString().slice(0, 16).replace("T09:00", ""));
}

describe("expand", () => {
  // Examples from RFC 5545 section 3.8.5.3, and what calendar apps write.
  it.each([
    ["FREQ=DAILY;INTERVAL=10;COUNT=3", "1997-09-02", ["1997-09-02", "1997-09-12", "1997-09-22"]],
    ["FREQ=DAILY;BYDAY=MO,FR;COUNT=3", "1997-09-01", ["1997-09-01", "1997-09-05", "1997-09-08"]],
    [
      "FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=MO",
      "1997-08-05",
      ["1997-08-05", "1997-08-10", "1997-08-19", "1997-08-24"],
    ],
    [
      "FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=SU",
      "1997-08-05",
      ["1997-08-05", "1997-08-17", "1997-08-19", "1997-08-31"],
    ],
    ["FREQ=MONTHLY;COUNT=3;BYDAY=1FR", "1997-09-05", ["1997-09-05", "1997-10-03", "1997-11-07"]],
    ["FREQ=MONTHLY;COUNT=3;BYDAY=-2MO", "1997-09-22", ["1997-09-22", "1997-10-20", "1997-11-17"]],
    [
      "FREQ=MONTHLY;BYMONTHDAY=-3;COUNT=3",
      "1997-09-28",
      ["1997-09-28", "1997-10-29", "1997-11-28"],
    ],
    ["FREQ=MONTHLY;COUNT=3", "1997-01-31", ["1997-01-31", "1997-03-31", "1997-05-31"]],
    [
      "FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13;COUNT=3",
      "1998-02-13",
      ["1998-02-13", "1998-03-13", "1998-11-13"],
    ],
    [
      "FREQ=MONTHLY;COUNT=3;BYDAY=TU,WE,TH;BYSETPOS=3",
      "1997-09-04",
      ["1997-09-04", "1997-10-07", "1997-11-06"],
    ],
    [
      "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=3",
      "2026-01-30",
      ["2026-01-30", "2026-02-27", "2026-03-31"],
    ],
    [
      "FREQ=YEARLY;COUNT=4;BYMONTH=6,7",
      "1997-06-10",
      ["1997-06-10", "1997-07-10", "1998-06-10", "1998-07-10"],
    ],
    ["FREQ=YEARLY;BYDAY=20MO;COUNT=3", "1997-05-19", ["1997-05-19", "1998-05-18", "1999-05-17"]],
    ["FREQ=YEARLY;BYMONTHDAY=1;COUNT=3", "1997-01-01", ["1997-01-01", "1997-02-01", "1997-03-01"]],
    [
      "FREQ=YEARLY;INTERVAL=4;BYMONTH=11;BYDAY=TU;BYMONTHDAY=2,3,4,5,6,7,8;COUNT=3",
      "1996-11-05",
      ["1996-11-05", "2000-11-07", "2004-11-02"],
    ],
    ["FREQ=YEARLY;COUNT=3", "2024-02-29", ["2024-02-29", "2028-02-29", "2032-02-29"]],
    ["FREQ=DAILY;BYMONTH=1;BYMONTHDAY=-1;COUNT=2", "1998-01-31", ["1998-01-31", "1999-01-31"]],
  ])("%s", (rule, start, days) => {
    expect(list(rule, `${start}T09:00`)).toEqual(days);
  });

  it("does several times a day", () => {
    expect(list("FREQ=DAILY;BYHOUR=9,14;BYMINUTE=0,30;COUNT=5", "2026-03-02T09:00")).toEqual([
      "2026-03-02",
      "2026-03-02T09:30",
      "2026-03-02T14:00",
      "2026-03-02T14:30",
      "2026-03-03",
    ]);
  });

  it("counts a start the rule does not name", () => {
    expect(list("FREQ=WEEKLY;BYDAY=FR;COUNT=2", "2026-03-02T09:00")).toEqual([
      "2026-03-02",
      "2026-03-06",
    ]);
  });

  it("gives the same days when it skips ahead", () => {
    for (const rule of [
      "FREQ=DAILY;INTERVAL=3",
      "FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,SU",
      "FREQ=MONTHLY;INTERVAL=5;BYDAY=-1FR",
      "FREQ=YEARLY;INTERVAL=3;BYMONTH=2,9",
    ]) {
      const all = list(rule, "2001-02-06T09:00", 100_000, undefined, 40);
      const late = list(rule, "2001-02-06T09:00", 5, "2026-03-04T00:00");
      expect(late, rule).toEqual(all.filter((d) => d >= "2026-03-04").slice(0, 5));
    }
  });

  it("ends for a day that never comes", () => {
    for (const freq of ["DAILY", "MONTHLY", "YEARLY"]) {
      const rule = `FREQ=${freq};BYMONTH=2;BYMONTHDAY=30`;
      expect(list(rule, "2026-01-01T09:00"), rule).toEqual(["2026-01-01"]);
    }
  });

  it("stops when the budget is spent", () => {
    const rule = parseRule("FREQ=DAILY");
    const span = { from: wall("2026-01-01T09:00"), to: wall("2027-01-01T09:00") };
    expect(() => rule && expand(rule, span.from, undefined, span, new Budget(100))).toThrow(
      "repeats too many events",
    );
  });
});

describe("parseRule", () => {
  it.each([
    "",
    "FREQ=SECONDLY",
    "FREQ=DAILY;INTERVAL=0",
    "FREQ=DAILY;COUNT=-1",
    "FREQ=DAILY;FREQ=WEEKLY",
    "FREQ=DAILY;BYMONTH=13",
    "FREQ=DAILY;BYMONTHDAY=0",
    "FREQ=DAILY;BYDAY=XX",
    "FREQ=DAILY;WKST=XX",
    "FREQ=YEARLY;BYYEARDAY=100",
    "RSCALE=CHINESE;FREQ=YEARLY",
    "FREQ=DAILY;BYHOUR=1,2,3,4,5;BYMINUTE=1,2,3,4,5",
  ])("refuses %j", (text) => {
    expect(parseRule(text)).toBeNull();
  });
});
